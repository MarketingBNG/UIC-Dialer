"""AI call summary with Claude: summary, action items, sentiment, tags, and which speaker is the staff member.

Reads the English text (each segment's `en`, else its original text) with speaker names when the transcript
has them (Fireflies). Structured output (JSON schema) like translate.py; Sonnet by default (SUMMARY_MODEL).
`summarize_batch` uses the Message Batches API (50% off) for backlog calls.
"""

import json
import time

from .translate import SONNET
from .batches import batch_results, open_batch, wait_batch

SENTIMENTS = ("positive", "neutral", "negative", "mixed")
ROLES = ("Agent", "Customer", "Unknown")
PARTIES = ("CUSTOMER", "COLLEAGUE", "PERSONAL", "UNKNOWN")
# Long calls are cut here (about 50k tokens) so one call can't run away with the monthly cap.
MAX_CHARS = 200_000
MAX_ITEMS, MAX_TAGS = 20, 8

PROMPT = """You summarise phone calls between staff of USA India CFO (an Indian accounting / CFO services firm)
and the people they call (clients, prospects, vendors). The transcript is below, one line per utterance,
"speaker: text" when speakers are known. The staff member on this call is: {agent}.
{customer}
The transcript was made by software from a phone line: words are misheard, sentences are cut and a line may be given to
the wrong speaker. "(?)" marks a guess and "[unclear]" a part nobody could make out. Read the whole call and go by what
was meant, not by the broken wording. Never invent.

Return:
- summary: 2-5 plain sentences: who called whom, why, what was agreed. Only what the call makes clear: leave out broken
  sentences, and give a figure marked (?) as "about" or "possibly", not as a fact. Don't write about the transcript.
- actionItems: concrete follow-ups ("Send GSTR-3B draft to client by Friday"); empty list if none.
- sentiment: the customer's overall sentiment: positive, neutral, negative or mixed.
- tags: up to 8 short topic tags (e.g. GST, TDS, ITR, payroll, invoice, payment follow-up, onboarding).
- speakerRoles: for every distinct speaker name in the transcript, "Agent" if it is the staff member
  (the firm's side), "Customer" if it is the other party, "Unknown" if you can't tell. Empty list when the
  lines have no speaker names.
- otherParty: who the other person is: "COLLEAGUE" when both work for the firm (they discuss our clients, staff or
  work as one team), "PERSONAL" for family, friends or private matters, "CUSTOMER" for a client, prospect, vendor or
  anyone else outside the firm, "UNKNOWN" if you can't tell.
- clarity: 0-100, how much of the call can be understood from this transcript: 100 everything makes sense, 70 a few odd
  words, 50 the subject is clear but many statements are not, under 40 only fragments make sense.
Keep names, amounts and tax terms exactly. Write in English.

Transcript:
"""

SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "actionItems": {"type": "array", "items": {"type": "string"}},
        "sentiment": {"type": "string", "enum": list(SENTIMENTS)},
        "tags": {"type": "array", "items": {"type": "string"}},
        "speakerRoles": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"speaker": {"type": "string"}, "role": {"type": "string", "enum": list(ROLES)}},
                "required": ["speaker", "role"],
                "additionalProperties": False,
            },
        },
        "otherParty": {"type": "string", "enum": list(PARTIES)},
        "clarity": {"type": "integer"},
    },
    "required": ["summary", "actionItems", "sentiment", "tags", "speakerRoles", "otherParty", "clarity"],
    "additionalProperties": False,
}


class SummaryError(Exception):
    # Set when retrying cannot help (reply cut at max_tokens, empty transcript): no more paid attempts, and the
    # server is told not to re-queue the job.
    permanent: bool = False
    """`usage` (when set) is what Claude charged for the failed attempts, reported so the monthly cap counts it."""
    usage: dict | None = None


def customer_text(customer: dict | None) -> str:
    """Who the customer is (job["customer"], from the contact), so a misheard name is not taken for someone else."""
    name = " ".join(str((customer or {}).get("name") or "").split())
    company = " ".join(str((customer or {}).get("company") or "").split())
    if not name and not company:
        return "The customer's name is not known. Names in the transcript may be misheard."
    who = f"{name} (company: {company})" if name and company else name or f"someone at {company}"
    return (f"The customer is saved in our contacts as: {who}. The transcript may have misheard names: when a name in it "
            "sounds like this one or like the staff member's, it is that person; write it as given here.")


def transcript_lines(transcript: dict) -> tuple[list[str], list[str]]:
    """("speaker: text" lines, distinct speaker names in order). English where a translation exists."""
    segs = transcript.get("segments") or []
    if not segs:
        text = transcript.get("textEn") or transcript.get("text") or ""
        return [ln.strip() for ln in text.splitlines() if ln.strip()], []
    lines, speakers = [], []
    for s in segs:
        text = " ".join(str(s.get("en") or s.get("text") or "").split())
        if not text:
            continue
        sp = str(s.get("speaker") or "").strip()
        if sp and sp not in speakers:
            speakers.append(sp)
        lines.append(f"{sp}: {text}" if sp else text)
    return lines, speakers


def request_params(model: str, lines: list[str], agent: str | None, customer: dict | None = None) -> dict:
    body = "\n".join(lines)
    if len(body) > MAX_CHARS:
        body = body[:MAX_CHARS] + "\n[transcript cut here: too long]"
    params = {
        "model": model,
        "max_tokens": 4000,
        "messages": [{"role": "user", "content": PROMPT.format(agent=agent or "not known",
                                                                      customer=customer_text(customer)) + body}],
        "output_config": {"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
    }
    if model.startswith("claude-sonnet"):
        params["thinking"] = {"type": "between_tools"}
    return params


def _clean_list(v, limit: int, width: int) -> list[str]:
    out = [" ".join(str(x).split())[:width] for x in (v or []) if str(x).strip()]
    return out[:limit]


def parse_reply(msg, speakers: list[str]) -> dict:
    if msg.stop_reason in ("refusal", "max_tokens"):
        e = SummaryError(f"stop_reason={msg.stop_reason}")
        e.permanent = msg.stop_reason == "max_tokens"
        raise e
    try:
        text = next(b.text for b in msg.content if b.type == "text")
        d = json.loads(text)
        summary = str(d["summary"]).strip()
    except (StopIteration, ValueError, KeyError, TypeError) as e:
        raise SummaryError(f"bad summary reply: {e}") from e
    if not summary:
        raise SummaryError("empty summary")
    sentiment = d.get("sentiment") if d.get("sentiment") in SENTIMENTS else "neutral"
    # Only speakers that are really in the transcript, each once; missing ones are Unknown.
    roles = {}
    for r in d.get("speakerRoles") or []:
        sp, role = str(r.get("speaker", "")).strip(), r.get("role")
        if sp in speakers and sp not in roles:
            roles[sp] = role if role in ROLES else "Unknown"
    return {
        "summary": summary[:20_000],
        "actionItems": _clean_list(d.get("actionItems"), MAX_ITEMS, 2000),
        "sentiment": sentiment,
        "tags": _clean_list(d.get("tags"), MAX_TAGS, 100),
        "speakerRoles": [{"speaker": sp, "role": roles.get(sp, "Unknown")} for sp in speakers],
        # None when missing or odd: the call then counts as a customer's, and as clear enough.
        "party": party if (party := str(d.get("otherParty") or "").upper()) in PARTIES else None,
        "clarity": max(0, min(100, round(c))) if isinstance(c := d.get("clarity"), (int, float)) and not isinstance(c, bool) else None,
    }


def _usage(msg, model: str) -> dict:
    return {"model": model, "input_tokens": msg.usage.input_tokens, "output_tokens": msg.usage.output_tokens}


def _add_usage(a: dict, b: dict | None) -> dict:
    if not b:
        return dict(a)
    return {**b, "model": b.get("model") or a["model"], "input_tokens": a["input_tokens"] + b["input_tokens"],
            "output_tokens": a["output_tokens"] + b["output_tokens"]}


def summarize_call(client, transcript: dict, agent: str | None = None, model: str = SONNET) -> tuple[dict, dict]:
    """Live calls: one request now (one retry on a bad reply). Returns (summary dict, usage)."""
    lines, speakers = transcript_lines(transcript)
    if not lines:
        e = SummaryError("empty transcript")
        e.permanent = True
        raise e
    tried, err = [], None
    for _ in range(2):
        msg = client.messages.create(**request_params(model, lines, agent, transcript.get("customer")))
        tried.append(_usage(msg, model))
        try:
            out = parse_reply(msg, speakers)
        except SummaryError as e:
            err = e
            if e.permanent:
                break  # the same request would be cut off again, and paid again
            continue
        return out, {"model": model, "input_tokens": sum(u["input_tokens"] for u in tried),
                     "output_tokens": sum(u["output_tokens"] for u in tried)}
    err.usage = {"model": model, "input_tokens": sum(u["input_tokens"] for u in tried),
                 "output_tokens": sum(u["output_tokens"] for u in tried)}
    raise err


def summarize_batch(client, calls: dict[str, tuple[dict, str | None]], model: str = SONNET, poll_s: int = 30,
                    batch_id: str | None = None, on_submit=None, guard=None, allowed=None) -> dict:
    """Backlog: one Message Batch. `calls` is {id: (transcript, agent)}. Returns {id: (summary, usage) | Exception}."""
    results: dict = {}
    todo = {}
    for cid, (transcript, agent) in calls.items():
        lines, speakers = transcript_lines(transcript)
        if lines:
            todo[cid] = (lines, speakers, agent)
        else:
            results[cid] = SummaryError("empty transcript")
            results[cid].permanent = True
    if not todo:
        return results
    bid = open_batch(client, lambda: [
        {"custom_id": cid, "params": request_params(model, lines, agent, calls[cid][0].get("customer"))}
        for cid, (lines, _, agent) in todo.items()
    ], batch_id, on_submit, guard, allowed)
    wait_batch(client, bid, poll_s)
    for r in batch_results(client, bid, poll_s):
        if r.custom_id not in todo:
            continue
        _, speakers, agent = todo[r.custom_id]
        if r.result.type != "succeeded":
            results[r.custom_id] = SummaryError(f"batch result {r.result.type}")
            continue
        msg = r.result.message
        try:
            results[r.custom_id] = (parse_reply(msg, speakers), _usage(msg, model))
        except SummaryError as cut:
            if cut.permanent:  # too long for one reply: a live redo would hit the same limit
                cut.usage = _usage(msg, model)
                results[r.custom_id] = cut
                continue
            # Rare: redo this one call live. The failed batch reply was billed too, so its tokens are added.
            failed = _usage(msg, model)
            try:
                out, usage = summarize_call(client, calls[r.custom_id][0], agent, model)
                results[r.custom_id] = (out, _add_usage(failed, usage))
            except Exception as e:  # noqa: BLE001 - fails only this call
                e.usage = _add_usage(failed, getattr(e, "usage", None))
                results[r.custom_id] = e
    return results
