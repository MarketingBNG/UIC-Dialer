"""Fireflies.ai transcription over its GraphQL API.

Flow per job (all coordination goes through our API, never the DB):
  reserve minutes (server-side budget) -> signed public audio URL -> uploadAudio (with a webhook link)
  -> hand the job back to wait (Fireflies can take hours; nothing holds a worker meanwhile).
  The job comes back when the webhook fires, or every ~15 min regardless: one quick check, then either the
  transcript (report actual minutes, optionally deleteTranscript for privacy) or hand it back again.

Docs: https://docs.fireflies.ai/graphql-api/mutation/upload-audio
      https://docs.fireflies.ai/graphql-api/query/transcripts
      https://docs.fireflies.ai/graphql-api/query/transcript
      https://docs.fireflies.ai/graphql-api/mutation/delete-transcript
      https://docs.fireflies.ai/fundamentals/limits
      https://docs.fireflies.ai/miscellaneous/error-codes
"""

from __future__ import annotations

import math
import threading
import re
import time
from datetime import UTC, datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import TYPE_CHECKING, Any

import httpx
import structlog

from ..config import Settings
from . import Deferred, PermanentError, Transcript

if TYPE_CHECKING:
    from ..main import Api

log = structlog.get_logger()

URL = "https://api.fireflies.ai/graphql"

# Fireflies accepts mp3, mp4, wav, m4a, ogg. Everything else (amr, 3gp, raw aac,
# opus, webm...) fails with UNSUPPORTED_FORMAT so it can be retried with another provider.
SUPPORTED_MIME = {
    "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a", "video/mp4",
    "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg",
}
MAX_BYTES = 200 * 1024 * 1024

# Errors that mean "stop sending until an admin looks": plan, payment, quota.
HARD_STOP_CODES = {"paid_required", "account_cancelled", "require_ai_credits", "feature_disabled"}
HARD_STOP_TEXT = re.compile(
    r"quota|limit (has been )?(reached|exceeded)|exceed(ed|s)? .*limit|insufficient .*(credit|minute)|upgrade (your )?plan",
    re.I,
)

# Rate limiting is transient; never mistake it for a quota hard stop.
RATE_TEXT = re.compile(r"rate|too many|per minute|requests", re.I)

UPLOAD = """mutation uploadAudio($input: AudioUploadInput) {
  uploadAudio(input: $input) { success title message }
}"""
FIND = """query Find($fromDate: DateTime, $skip: Int) {
  transcripts(keyword: "uic-", scope: "title", fromDate: $fromDate, mine: true, limit: 50, skip: $skip) { id title }
}"""
# One shared list of our recent uploads answers "has Fireflies made it yet?" for every waiting job, instead of one
# search per job per poll (that hit Fireflies' rate limit with 20 jobs). Refreshed at most this often.
FIND_EVERY_S = 20.0
FIND_MAX_PAGES = 10
GET = """query Get($id: String!) {
  transcript(id: $id) {
    id title duration
    meeting_info { silent_meeting summary_status }
    sentences { index speaker_name text start_time end_time }
  }
}"""
DELETE = """mutation Delete($id: String!) { deleteTranscript(id: $id) { id } }"""
LEFTOVERS = """query Leftovers($toDate: DateTime, $skip: Int) {
  transcripts(keyword: "uic-", scope: "title", toDate: $toDate, mine: true, limit: 50, skip: $skip) { id title }
}"""
OUR_TITLE = re.compile(r"^uic-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$")


class HardStop(Exception):
    """Fireflies refused for plan/quota/payment reasons; all sends must stop."""


class FirefliesError(Exception):
    def __init__(self, code: str | None, message: str) -> None:
        super().__init__(f"{code or 'error'}: {message}")
        self.code = code


class FirefliesProvider:
    name = "fireflies"
    SUPPORTED_MIME = SUPPORTED_MIME
    remote = True  # needs no local audio file; works through the API (see main.process_job)

    def __init__(self, settings: Settings, transport: httpx.BaseTransport | None = None, sleep=time.sleep) -> None:
        if not settings.fireflies_api_key:
            raise SystemExit("FIREFLIES_API_KEY is required for TRANSCRIBE_PROVIDER=fireflies")
        self.sleep = sleep
        self._find_lock = threading.Lock()
        self._found: dict[str, str] = {}  # title -> transcript id, from the last shared list
        self._found_at: float | None = None
        self._slept = 0.0  # added to the clock by tests
        self.client = httpx.Client(
            headers={"Authorization": f"Bearer {settings.fireflies_api_key}"},
            timeout=httpx.Timeout(60, connect=10),
            transport=transport,
        )

    # Kept for the Provider protocol; Fireflies pulls audio from a URL instead.
    def transcribe(self, *_: Any) -> Transcript:
        raise PermanentError("fireflies provider runs via transcribe_job")

    # ---- GraphQL ------------------------------------------------------------

    def _gql(self, query: str, variables: dict, max_tries: int = 6, retry_transport: bool = True) -> dict:
        for attempt in range(1, max_tries + 1):
            try:
                res = self.client.post(URL, json={"query": query, "variables": variables})
            except httpx.TransportError:
                if attempt == max_tries or not retry_transport:
                    raise
                self.sleep(min(2**attempt, 60))
                continue
            body: dict = {}
            try:
                body = res.json()
            except ValueError:
                pass
            errors = body.get("errors") or []
            codes = [_code(e) for e in errors]
            if res.status_code == 429 or "too_many_requests" in codes:
                wait = _retry_after(res, errors)
                log.warning("fireflies rate limited", wait_s=wait, attempt=attempt)
                if attempt == max_tries:
                    raise FirefliesError("too_many_requests", "rate limited")
                self.sleep(wait)
                continue
            for e, code in zip(errors, codes):
                msg = str(e.get("message", ""))
                if code in HARD_STOP_CODES or (HARD_STOP_TEXT.search(msg) and not RATE_TEXT.search(msg)):
                    raise HardStop(f"{code or 'error'}: {msg}"[:1000])
            if res.status_code >= 500 and not errors:
                if attempt == max_tries:
                    res.raise_for_status()
                self.sleep(min(2**attempt, 60))
                continue
            if errors:
                e = errors[0]
                raise FirefliesError(codes[0], str(e.get("message", "")))
            if res.status_code == 401:
                raise PermanentError("Fireflies 401: bad FIREFLIES_API_KEY")
            res.raise_for_status()
            return body.get("data") or {}
        raise FirefliesError(None, "unreachable")

    # ---- Job flow -------------------------------------------------------------

    def transcribe_job(self, api: Api, job: dict, language: str | None) -> Transcript:
        job_id, call_id = job["jobId"], job["callId"]
        mime = (job.get("mimeType") or "").lower()
        if mime not in SUPPORTED_MIME:
            raise PermanentError(f"UNSUPPORTED_FORMAT: Fireflies does not accept {mime or 'unknown type'}; "
                                 "retry this call with another provider")

        r = api.fireflies_reserve(job_id)
        if r.get("status") != "reserved":
            raise Deferred(f"{r.get('reason')}: {r.get('message')} (retry at {r.get('retryAt')})")
        reservation = r["reservationId"]
        uploaded = bool(r.get("uploaded"))
        title = f"uic-{call_id}"
        try:
            if not uploaded:
                signed = api.fireflies_audio_url(call_id)
                if not signed["url"].startswith("https://"):
                    raise PermanentError("CONFIG: PUBLIC_URL must be https for Fireflies to fetch audio")
                inp: dict[str, Any] = {
                    "url": signed["url"],
                    "title": title,
                    "client_reference_id": call_id,
                    # Short calls are often under Fireflies' 50 KB minimum.
                    "bypass_size_check": True,
                }
                if language:
                    inp["custom_language"] = language
                if signed.get("webhookUrl"):
                    inp["webhook"] = signed["webhookUrl"]
                try:
                    # No transport retry: a dropped connection may mean Fireflies already
                    # queued the file. Treat it as uploaded so the retry only polls.
                    data = self._gql(UPLOAD, {"input": inp}, retry_transport=False)
                except httpx.TransportError:
                    api.fireflies_uploaded(reservation)
                    uploaded = True
                    raise
                out = data.get("uploadAudio") or {}
                if not out.get("success"):
                    raise FirefliesError("upload_failed", str(out.get("message") or out))
                api.fireflies_uploaded(reservation)
                uploaded = True
                log.info("fireflies upload queued", job_id=job_id, call_id=call_id)
                self._hand_back(api, job_id)  # just uploaded: never ready yet
            t = self._check_once(title)
            if t is None:
                self._hand_back(api, job_id)
        except HardStop as e:
            log.error("fireflies hard stop", error=str(e))
            if not uploaded:
                api.fireflies_finalize(reservation)
            api.fireflies_block(str(e), job_id)
            raise Deferred(str(e)) from e
        except BaseException:
            # Not uploaded -> give the minutes back. Uploaded -> keep the reservation so
            # the retry only polls (never uploads, and pays, twice).
            if not uploaded:
                api.fireflies_finalize(reservation)
            raise

        duration_min = t.get("duration")
        actual = math.ceil(float(duration_min)) if duration_min else None
        api.fireflies_finalize(reservation, actual)

        sentences = sorted(t.get("sentences") or [], key=lambda s: s.get("index") or 0)
        segments = []
        for s in sentences:
            seg = {"start": _num(s.get("start_time")), "end": _num(s.get("end_time")),
                   "text": str(s.get("text") or "").strip()}
            if s.get("speaker_name"):
                seg["speaker"] = str(s["speaker_name"])
            segments.append(seg)
        text = "\n".join(s["text"] for s in segments if s["text"])

        # The Fireflies copy is NOT deleted here: at this point our server has not stored the transcript yet. If
        # that save then failed (server restarting, lock lost) the transcript existed nowhere and the call was paid
        # for again or waited forever. sweep_leftovers deletes it later, only once our server has the transcript.
        return Transcript(text=text, provider=self.name, language=language, segments=segments)

    def sweep_leftovers(self, api: Api, min_age_s: float = 3600) -> int:
        """Delete our uploads (title uic-<callId>) that a failed delete left in Fireflies.
        Only ones older than min_age_s whose transcript is already saved on our server,
        so a job still waiting for Fireflies is never affected. Returns how many were deleted."""
        to_date = (datetime.now(UTC) - timedelta(seconds=min_age_s)).isoformat().replace("+00:00", "Z")
        found: list[dict] = []
        for page in range(20):  # at most 1000 per sweep; the next sweep picks up the rest
            batch = self._gql(LEFTOVERS, {"toDate": to_date, "skip": page * 50}).get("transcripts") or []
            found += batch
            if len(batch) < 50:
                break
        deleted = 0
        for t in found:
            m = OUR_TITLE.match(t.get("title") or "")
            if not m or not api.has_transcript(m.group(1)):
                continue
            try:
                self._gql(DELETE, {"id": t["id"]}, max_tries=3)
                deleted += 1
            except FirefliesError as e:
                if e.code != "object_not_found":  # already gone; search can list deleted ones for a while
                    log.warning("fireflies sweep delete failed", transcript_id=t["id"], error=str(e))
            except Exception as e:  # noqa: BLE001 - try again next sweep
                log.warning("fireflies sweep delete failed", transcript_id=t["id"], error=str(e))
        return deleted

    def _find_id(self, title: str, since: str) -> str | None:
        """Transcript id for [title] from the shared list of our recent uploads (one list call per FIND_EVERY_S
        for all waiting jobs). Only one thread refreshes; the others use its result."""
        with self._find_lock:
            now = time.monotonic() + self._slept
            if title not in self._found and (self._found_at is None or now - self._found_at >= FIND_EVERY_S):
                found: dict[str, str] = {}
                for page in range(FIND_MAX_PAGES):
                    batch = self._gql(FIND, {"fromDate": since, "skip": page * 50}).get("transcripts") or []
                    found.update({x["title"]: x["id"] for x in batch if x.get("title") and x.get("id")})
                    if len(batch) < 50:
                        break
                self._found, self._found_at = found, now
            return self._found.get(title)

    def _check_once(self, title: str) -> dict | None:
        """The transcript if Fireflies has finished it, else None. One look, no waiting."""
        since = (datetime.now(UTC) - timedelta(days=3)).isoformat().replace("+00:00", "Z")
        transcript_id = self._find_id(title, since)
        if transcript_id is None:
            return None
        t = self._gql(GET, {"id": transcript_id}).get("transcript") or {}
        silent = (t.get("meeting_info") or {}).get("silent_meeting")
        return t if t.get("sentences") or silent else None

    @staticmethod
    def _hand_back(api: Api, job_id: str) -> None:
        """The job waits on the server (not counted as an attempt) until the webhook or the next recheck."""
        status = api.fireflies_wait(job_id)
        raise Deferred("Fireflies gave no transcript in 24h; job failed" if status == "failed"
                       else "waiting for Fireflies")


def _code(e: dict) -> str | None:
    return e.get("code") or (e.get("extensions") or {}).get("code")


def _retry_after(res: httpx.Response, errors: list[dict]) -> float:
    """Seconds to wait: Retry-After header (seconds or HTTP date), else metadata.retryAfter (epoch ms)."""
    h = res.headers.get("retry-after")
    wait: float | None = None
    if h:
        try:
            wait = float(h)
        except ValueError:
            try:
                wait = (parsedate_to_datetime(h) - datetime.now(UTC)).total_seconds()
            except (TypeError, ValueError):
                wait = None
    if wait is None:
        for e in errors:
            ms = ((e.get("extensions") or {}).get("metadata") or {}).get("retryAfter")
            if isinstance(ms, (int, float)):
                wait = ms / 1000 - time.time()
                break
    return max(1.0, min(wait if wait is not None else 60.0, 900.0))


def _num(v: Any) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None
