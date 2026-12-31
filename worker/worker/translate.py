"""Translate a transcript's segments to English with Claude, keeping one English line per segment.

Cost levers (measured on 18 real calls: output ~63% of cost, ~30% of output was thinking):
- lines already in English are sent only to be read (no output), and a call with nothing else makes no request;
- Sonnet with thinking off by default; Opus only for hard calls (Urdu/Arabic-script speech-to-text output);
- compact input ("n|text", "-|text" for English lines) and output (bare list of strings), low effort;
- `translate_batch` uses the Message Batches API (50% off) for backlog calls.
"""

import json
import re
import time
from .batches import batch_results, open_batch, wait_batch

SONNET = "claude-sonnet-5-5"
OPUS = "claude-opus-5-5"

PROMPT = """You translate phone calls of an Indian accounting/CFO services firm (USA India CFO) into English. Each line is what
speech-to-text heard on a phone line, in Hindi, English or Hinglish, written in Devanagari, Latin or Urdu script. It
often mishears: it writes English words and numbers in Hindi script, swaps a word for one that sounds like it, joins
words, and cuts one sentence over two lines.
{about}
Read all the lines first and work out what the call is about. Then give each numbered line in natural English as what
the speaker meant, not word for word:
- A word that makes no sense in this call is a misheard one: use the word that sounds like it and fits
  ("क्वारी" can be query, "बैंक का उन तो पन" is bank account open).
- Two lines can be halves of one sentence: translate each half so that they read on.
- Figures: go by the sound ("नाइनटीन ट्वेंटी" is nineteen twenty, 1,920). The same figure comes back in a call;
  let the lines agree. When it isn't clear which amount is meant, write it in words as it was said.
- Keep names, numbers, amounts, company and tax terms (GST, TDS, PAN, ITR, ITC, etc.) exactly.
- Never invent. Put (?) after a word or figure that is only your best guess, and write [unclear] for a part nobody
  could make out. Use them only where the meaning is really in doubt.
Lines that start with "-" are already in English: read them, but don't return them. Never drop or merge a numbered
line. Return a JSON list "en" with exactly one English string per numbered line, in order.

Lines ("index|text"):
"""


def about_call(job: dict) -> str:
    """Who is on the call and the words said on our calls, from the claimed job; "" when the server sends neither."""
    out = []
    if agent := " ".join(str(job.get("agentName") or "").split()):
        out.append(f"The staff member is {agent}.")
    customer = job.get("customer") or {}
    name, company = (" ".join(str(customer.get(k) or "").split()) for k in ("name", "company"))
    if name or company:
        out.append(f"The other person is saved as: {name or 'someone'}{f' ({company})' if company else ''}.")
    if words := [str(w) for w in job.get("words") or []]:
        out.append(f"Words and names often said on our calls (a misheard word is often one of these): {', '.join(words)}.")
    return "\n".join(out)


SCHEMA = {
    "type": "object",
    "properties": {"en": {"type": "array", "items": {"type": "string"}}},
    "required": ["en"],
    "additionalProperties": False,
}

_ARABIC = re.compile(r"[؀-ۿݐ-ݿ]")
_WORD = re.compile(r"[a-z']+")
# Common romanized Hindi words (English look-alikes like "to", "the", "main" left out): a Latin-script
# line containing any of these still needs translating.
_HINGLISH = set("""
hai hain haan nahi nahin nai kya kyu kyun kaise kaisa kaun kab kahan kidhar yaha yahan waha wahan toh bhi aur
lekin mein mujhe mera meri mere tera teri tum tumhe aap aapka aapki aapke hum humko hamara apna apni apne ka
ki ke ko se tak wala wali wale woh wo ye yeh iska uska unka theek thik achha acha accha haanji ji jee sahi
bilkul matlab abhi phir aaj parso jaldi kar karo karna karke kiya kiye karenge karunga karte karta karti hoga
hogi hoge hua hui hue thi raha rahi rahe gaya gayi gaye diya diye dena dedo lena liya bhej bhejo bhejna bhejdo
dekho bolo bata batao bataiye samjha samjho chahiye chalo sakte sakta sakti paisa paise baat bhai didi
""".split())


def needs_translation(text: str) -> bool:
    """False only for lines that look like plain English (Latin script, no common Hindi words)."""
    t = text.strip()
    if not t:
        return False
    if not t.isascii():
        return True
    return any(w in _HINGLISH for w in _WORD.findall(t.lower()))


def pick_model(texts: list[str]) -> str:
    """Opus only where speech-to-text produced Urdu/Arabic script (hard, garbled); Sonnet otherwise."""
    return OPUS if any(_ARABIC.search(t) for t in texts) else SONNET


class TranslationError(Exception):
    """`usage` (when set) is what Claude charged for the failed attempts, reported so the monthly cap counts it."""
    usage: dict | None = None
    # True when another attempt cannot help (the reply hit max_tokens: the transcript is too long for one request).
    permanent: bool = False


def plan(segments: list[dict], model: str | None = None) -> tuple[list[int], list[str], str]:
    """Which segment indexes to send, their cleaned text, and the model to use."""
    texts = [" ".join(s.get("text", "").split()) for s in segments]
    idx = [i for i, t in enumerate(texts) if needs_translation(t)]
    send = [texts[i] for i in idx]
    return idx, send, model or pick_model(send)


def numbered(segments: list[dict], idx: list[int]) -> str:
    """The whole call for the prompt: lines to translate are numbered, English ones are there to be understood by."""
    n = {i: k for k, i in enumerate(idx)}
    lines = [(n.get(i, "-"), " ".join(s.get("text", "").split())) for i, s in enumerate(segments)]
    return "\n".join(f"{k}|{t}" for k, t in lines if t)


def request_params(model: str, lines: str, about: str = "") -> dict:
    params = {
        "model": model,
        "max_tokens": 16000,
        "messages": [{"role": "user", "content": PROMPT.replace("{about}", about) + lines}],
        "output_config": {"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
    }
    if model.startswith("claude-sonnet"):
        # Sonnet 5.5 can skip thinking entirely (effort high or below); Opus 5.5 cannot.
        params["thinking"] = {"type": "between_tools"}
    return params


def parse_reply(msg, expected: int) -> list[str]:
    if msg.stop_reason in ("refusal", "max_tokens"):
        e = TranslationError(f"stop_reason={msg.stop_reason}")
        e.permanent = msg.stop_reason == "max_tokens"
        raise e
    try:
        text = next(b.text for b in msg.content if b.type == "text")
        en = json.loads(text)["en"]
        if not isinstance(en, list):
            raise TypeError("en is not a list")
    except (StopIteration, ValueError, KeyError, TypeError) as e:
        # A malformed reply must not escape as a non-TranslationError: in translate_batch that would
        # abort the whole batch (every already-billed result lost) instead of retrying this one call.
        raise TranslationError(f"bad translation reply: {e}") from e
    if len(en) != expected:
        raise TranslationError(f"expected {expected} lines, got {len(en)}")
    return en


def merge(segments: list[dict], idx: list[int], en: list[str]) -> list[dict]:
    """English for every segment: translated lines from Claude, English lines copied as they were."""
    out = [{**s, "en": " ".join(s.get("text", "").split())} for s in segments]
    for i, e in zip(idx, en):
        out[i]["en"] = e
    return out


def _usage(msg, model: str) -> dict:
    return {"model": model, "input_tokens": msg.usage.input_tokens, "output_tokens": msg.usage.output_tokens}


def _add_usage(a: dict, b: dict | None) -> dict:
    if not b:
        return dict(a)
    return {**b, "model": b.get("model") or a["model"], "input_tokens": a["input_tokens"] + b["input_tokens"],
            "output_tokens": a["output_tokens"] + b["output_tokens"]}


def translate_segments(client, segments: list[dict], model: str | None = None, about: str = "") -> tuple[list[dict], dict]:
    """Live calls: one request now. Returns (segments with `en`, usage). `model` overrides the routing.
    If the reply has the wrong number of lines it retries once, then falls back to Opus."""
    idx, send, model = plan(segments, model)
    if not send:
        return merge(segments, [], []), {"model": None, "input_tokens": 0, "output_tokens": 0}
    tried, err = [], None
    for m in dict.fromkeys([model, model, OPUS]):  # model, (model again if not Opus), Opus
        for _ in range(2 if m == model and m != OPUS else 1):
            msg = client.messages.create(**request_params(m, numbered(segments, idx), about))
            tried.append(_usage(msg, m))
            try:
                en = parse_reply(msg, len(send))
            except TranslationError as e:
                err = e
                if e.permanent:
                    break  # every model has the same output limit: more attempts are paid and fail the same way
                continue
            total = {"model": m, "input_tokens": sum(u["input_tokens"] for u in tried),
                     "output_tokens": sum(u["output_tokens"] for u in tried), "attempts": len(tried)}
            return merge(segments, idx, en), total
        if err is not None and err.permanent:
            break
    err.usage = {"model": tried[-1]["model"], "input_tokens": sum(u["input_tokens"] for u in tried),
                 "output_tokens": sum(u["output_tokens"] for u in tried)}
    raise err


def translate_batch(client, calls: dict[str, list[dict]], model: str | None = None, poll_s: int = 30,
                    batch_id: str | None = None, on_submit=None, guard=None, allowed=None,
                    about: dict[str, str] | None = None) -> dict:
    """Backlog: all calls in one Message Batch (50% off). Returns {call_id: (segments, usage) | TranslationError}.
    With [batch_id], waits for that earlier batch instead of sending a new one (resume after a worker restart)."""
    about = about or {}
    plans = {cid: plan(segs, model) for cid, segs in calls.items()}
    results: dict = {cid: (merge(calls[cid], [], []), {"model": None, "input_tokens": 0, "output_tokens": 0})
                     for cid, (_, send, _) in plans.items() if not send}
    todo = {cid: p for cid, p in plans.items() if p[1]}
    if not todo:
        return results
    bid = open_batch(client, lambda: [
        {"custom_id": cid, "params": request_params(m, numbered(calls[cid], idx), about.get(cid, ""))}
        for cid, (idx, _, m) in todo.items()
    ], batch_id, on_submit, guard, allowed)
    wait_batch(client, bid, poll_s)
    for r in batch_results(client, bid, poll_s):
        if r.custom_id not in todo:  # a resumed batch holds jobs this worker didn't claim
            continue
        idx, send, m = todo[r.custom_id]
        if r.result.type != "succeeded":
            results[r.custom_id] = TranslationError(f"batch result {r.result.type}")
            continue
        try:
            msg = r.result.message
            results[r.custom_id] = (merge(calls[r.custom_id], idx, parse_reply(msg, len(send))), _usage(msg, m))
        except TranslationError as cut:
            failed = _usage(msg, m)
            if cut.permanent:  # too long for one reply: a live redo would hit the same limit, and be paid again
                cut.usage = failed
                results[r.custom_id] = cut
                continue
            # Rare (a dropped line): redo this one call live, with retry and Opus fallback. The failed batch
            # reply was billed too, so its tokens are added to whatever the live retry reports.
            try:
                segs, usage = translate_segments(client, calls[r.custom_id], model, about.get(r.custom_id, ""))
                results[r.custom_id] = (segs, _add_usage(failed, usage))
            except Exception as e:  # noqa: BLE001 - API/network errors fail only this call, not the batch
                e.usage = _add_usage(failed, getattr(e, "usage", None))
                results[r.custom_id] = e
    return results
