import signal
import tempfile
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from pathlib import Path

import httpx
import structlog
from tenacity import retry, retry_if_exception, stop_after_attempt, wait_exponential

from .config import Settings, load_dotenv
from .pii import mask_segments, mask_text
from .providers import Deferred, PermanentError, Provider, load_provider

log = structlog.get_logger()

_EXT = {"audio/mp4": ".m4a", "audio/mpeg": ".mp3", "audio/aac": ".aac", "audio/amr": ".amr",
        "audio/3gpp": ".3gp", "audio/ogg": ".ogg", "audio/opus": ".opus", "audio/wav": ".wav",
        "audio/webm": ".webm"}

HEARTBEAT_SECONDS = 60
SWEEP_SECONDS = 6 * 3600


def _is_transient(e: BaseException) -> bool:
    """Network failures and 5xx/429 are worth retrying; other 4xx never succeed."""
    if isinstance(e, httpx.TransportError):
        return True
    return isinstance(e, httpx.HTTPStatusError) and (e.response.status_code >= 500 or e.response.status_code == 429)


_network_retry = retry(
    retry=retry_if_exception(_is_transient),
    wait=wait_exponential(multiplier=1, max=60),
    stop=stop_after_attempt(8),
    reraise=True,
)


class Api:
    """The worker's only link to the system: claim jobs, fetch audio, post results."""

    def __init__(self, settings: Settings, transport: httpx.BaseTransport | None = None) -> None:
        self.worker_id = settings.worker_id
        # Sent with claims for the server logs (the server ignores it).
        self.provider = settings.provider
        self.http = httpx.Client(
            base_url=settings.api_url,
            headers={"Authorization": f"Bearer {settings.worker_token}"},
            timeout=httpx.Timeout(120, connect=10),
            transport=transport,
        )

    @_network_retry
    def claim(self, limit: int, kinds: tuple[str, ...] = ("transcribe",)) -> list[dict]:
        res = self.http.post("/internal/jobs/claim", json={"workerId": self.worker_id, "limit": limit,
                                                           "kinds": list(kinds), "provider": self.provider})
        res.raise_for_status()
        return res.json()["jobs"]

    @_network_retry
    def download(self, audio_path: str, dest: Path) -> None:
        with self.http.stream("GET", audio_path) as res:
            res.raise_for_status()
            with dest.open("wb") as f:
                for chunk in res.iter_bytes(1 << 16):
                    f.write(chunk)

    def heartbeat(self, job_id: str) -> bool:
        """Refreshes our lock; False means another worker took the job over."""
        try:
            res = self.http.post(f"/internal/jobs/{job_id}/heartbeat", json={"workerId": self.worker_id})
            return res.status_code != 409
        except httpx.HTTPError:
            return True  # transient; try again next beat

    @_network_retry
    def set_batch(self, job_ids: list[str], batch_id: str) -> None:
        """Remembers the Claude batch these jobs were sent in, so a restarted worker resumes it."""
        res = self.http.post("/internal/jobs/batch-ref", json={"workerId": self.worker_id, "jobIds": job_ids,
                                                                "batchId": batch_id})
        res.raise_for_status()

    def release(self, job_id: str) -> None:
        """Shutdown: hands a held job straight back (attempt not counted, batch id kept). Best effort."""
        try:
            self.http.post(f"/internal/jobs/{job_id}/release", json={"workerId": self.worker_id}, timeout=10)
        except httpx.HTTPError:
            log.warning("could not release job", job_id=job_id)

    @_network_retry
    def post_result(self, job_id: str, payload: dict) -> None:
        res = self.http.post(f"/internal/jobs/{job_id}/result", json={"workerId": self.worker_id, **payload})
        if res.status_code == 409:
            log.warning("lost job lock; result discarded", job_id=job_id)
            return
        res.raise_for_status()

    # ---- Translation ----

    @_network_retry
    def get_transcript(self, call_id: str, tidy: bool = False) -> dict:
        """The stored transcript. `tidy`: rows joined and names corrected, for reading only (a translation is
        written back row by row, so it needs the stored rows)."""
        res = self.http.get(f"/internal/transcripts/{call_id}", params={"tidy": "1"} if tidy else None)
        res.raise_for_status()
        return res.json()

    @_network_retry
    def has_transcript(self, call_id: str) -> bool:
        res = self.http.get(f"/internal/transcripts/{call_id}")
        if res.status_code == 404:
            return False
        res.raise_for_status()
        return True

    @_network_retry
    def post_translation(self, job_id: str, payload: dict) -> None:
        res = self.http.post(f"/internal/jobs/{job_id}/translation", json={"workerId": self.worker_id, **payload})
        if res.status_code == 409:
            log.warning("lost job lock; translation discarded", job_id=job_id)
            return
        res.raise_for_status()

    @_network_retry
    def post_summary(self, job_id: str, payload: dict) -> None:
        res = self.http.post(f"/internal/jobs/{job_id}/summary", json={"workerId": self.worker_id, **payload})
        if res.status_code == 409:
            log.warning("lost job lock; summary discarded", job_id=job_id)
            return
        res.raise_for_status()

    @_network_retry
    def post_score(self, job_id: str, payload: dict) -> None:
        res = self.http.post(f"/internal/jobs/{job_id}/score", json={"workerId": self.worker_id, **payload})
        if res.status_code == 409:
            log.warning("lost job lock; score discarded", job_id=job_id)
            return
        res.raise_for_status()

    @_network_retry
    def post_brief(self, job_id: str, payload: dict) -> None:
        res = self.http.post(f"/internal/jobs/{job_id}/brief", json={"workerId": self.worker_id, **payload})
        if res.status_code == 409:
            log.warning("lost job lock; brief discarded", job_id=job_id)
            return
        res.raise_for_status()

    # ---- Compression ----

    @_network_retry
    def put_compressed(self, call_id: str, job_id: str, path: Path, sha256: str) -> None:
        """Uploads re-encoded audio; the server swaps it in (or keeps the original and says why)."""
        with path.open("rb") as f:
            res = self.http.put(f"/internal/calls/{call_id}/audio-compressed",
                                params={"jobId": job_id, "workerId": self.worker_id},
                                headers={"content-type": "audio/mp4", "x-content-sha256": sha256},
                                content=f.read())
        res.raise_for_status()

    # ---- Fireflies (server-side budget + signed audio URL) ----

    @_network_retry
    def fireflies_reserve(self, job_id: str) -> dict:
        res = self.http.post(f"/internal/fireflies/jobs/{job_id}/reserve", json={"workerId": self.worker_id})
        if res.status_code == 409:
            raise Deferred("lost job lock")
        res.raise_for_status()
        return res.json()

    @_network_retry
    def fireflies_audio_url(self, call_id: str) -> dict:
        res = self.http.get(f"/internal/fireflies/audio-url/{call_id}")
        res.raise_for_status()
        return res.json()

    @_network_retry
    def fireflies_uploaded(self, reservation_id: str, transcript_id: str | None = None) -> None:
        body = {"transcriptId": transcript_id} if transcript_id else {}
        res = self.http.post(f"/internal/fireflies/reservations/{reservation_id}/uploaded", json=body)
        if res.status_code != 409:
            res.raise_for_status()

    @_network_retry
    def fireflies_wait(self, job_id: str) -> str:
        """Hands a Fireflies job back to wait for its transcript: "waiting", or "failed" (gave up after 24h)."""
        res = self.http.post(f"/internal/fireflies/jobs/{job_id}/wait", json={"workerId": self.worker_id})
        if res.status_code == 409:
            raise Deferred("lost job lock")
        res.raise_for_status()
        return res.json().get("status", "waiting")

    @_network_retry
    def fireflies_finalize(self, reservation_id: str, actual_minutes: int | None = None) -> None:
        body = {"actualMinutes": actual_minutes} if actual_minutes is not None else {}
        res = self.http.post(f"/internal/fireflies/reservations/{reservation_id}/finalize", json=body)
        res.raise_for_status()

    @_network_retry
    def fireflies_block(self, error: str, job_id: str | None = None) -> None:
        body: dict = {"error": error[:2000]}
        if job_id:
            body |= {"jobId": job_id, "workerId": self.worker_id}
        res = self.http.post("/internal/fireflies/block", json=body)
        res.raise_for_status()


class _Heartbeat:
    """Keeps the job lock alive while a long transcription runs."""

    def __init__(self, api: Api, job_id: str) -> None:
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, args=(api, job_id), daemon=True)

    def _run(self, api: Api, job_id: str) -> None:
        while not self._stop.wait(HEARTBEAT_SECONDS):
            if not api.heartbeat(job_id):
                log.warning("lost job lock during transcription", job_id=job_id)
                return

    def __enter__(self) -> "_Heartbeat":
        self._thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self._stop.set()


def process_job(api: Api, provider: Provider, job: dict, language: str | None) -> None:
    job_id = job["jobId"]
    # The call language chosen in admin Settings (sent with the job) wins over this worker's own setting.
    lang = job.get("language") or language
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="uic-") as tmp, _Heartbeat(api, job_id):
        audio = Path(tmp) / f"audio{_EXT.get(job.get('mimeType') or '', '.bin')}"
        try:
            if getattr(provider, "remote", False):
                # e.g. Fireflies: fetches the audio itself from a signed URL.
                t = provider.transcribe_job(api, job, lang)  # type: ignore[attr-defined]
            else:
                api.download(job["audioPath"], audio)
                t = provider.transcribe(audio, job.get("mimeType"), lang)
        except Deferred as e:
            # The API already re-queued the job (budget / batch gate / hard stop).
            log.info("job deferred", job_id=job_id, reason=str(e))
            return
        except PermanentError as e:
            log.error("job failed permanently", job_id=job_id, error=str(e))
            api.post_result(job_id, {"ok": False, "error": str(e), "retryable": False})
            return
        except Exception as e:  # noqa: BLE001 - any provider error is reported and retried by the API
            log.exception("job failed", job_id=job_id)
            api.post_result(job_id, {"ok": False, "error": f"{type(e).__name__}: {e}", "retryable": True})
            return
        text, segments = t.text, t.segments
        if job.get("maskPii"):
            # Admin privacy setting: Aadhaar / card numbers never reach the database.
            text, segments = mask_text(text), mask_segments(segments)
            # Word-level timings split a number across words, so masking each word misses it:
            # drop the word list wherever the segment text needed masking.
            segments = [{k: v for k, v in m.items() if k != "words"}
                        if isinstance(m, dict) and isinstance(o, dict) and m.get("text") != o.get("text") else m
                        for m, o in zip(segments, t.segments)]
        payload = {"ok": True, "text": text, "provider": t.provider, "segments": segments}
        if t.language:
            payload["language"] = t.language
        if t.tag:
            payload["tag"] = t.tag
        api.post_result(job_id, payload)
    log.info("job done", job_id=job_id, call_id=job["callId"], seconds=round(time.monotonic() - started, 1),
             chars=len(text))


CLAIM_MAX = 20  # the API accepts at most 20 jobs per claim


def run(settings: Settings) -> None:
    provider = load_provider(settings)
    api = Api(settings)
    stopping = False

    def stop(*_: object) -> None:
        nonlocal stopping
        stopping = True
        log.info("stopping after running jobs finish")

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    log.info("worker started", worker_id=settings.worker_id, provider=provider.name, api=settings.api_url,
             concurrency=settings.fireflies_concurrency if getattr(provider, "remote", False) else settings.concurrency,
             translate=bool(settings.anthropic_api_key))
    translator = None
    if settings.anthropic_api_key:
        from .translator import Translator

        translator = Translator.start(api, settings, lambda: stopping)
    summarizer = None
    if settings.anthropic_api_key:
        from .summarizer import Summarizer

        summarizer = Summarizer.start(api, settings, lambda: stopping)
    scorer = None
    if settings.anthropic_api_key:
        from .scorer import Scorer

        scorer = Scorer.start(api, settings, lambda: stopping)
    briefer = None
    if settings.anthropic_api_key:
        from .briefer import Briefer

        briefer = Briefer.start(api, settings, lambda: stopping)

    compressor = None
    # Always ready when ffmpeg is there: the admin's Settings decide whether compress jobs are queued.
    from .compressor import Compressor, ffmpeg_available

    if ffmpeg_available():
        compressor = Compressor.start(api, settings.idle_max_sleep, lambda: stopping)
    else:
        log.warning("ffmpeg not found; compress jobs are left for another worker")

    if hasattr(provider, "sweep_leftovers"):
        threading.Thread(target=_sweep_loop, args=(api, provider, lambda: stopping), daemon=True,
                         name="fireflies-sweep").start()

    # Up to `concurrency` jobs run at once; we only claim as many as we have free slots,
    # so other workers can take the rest of the queue.
    # A remote provider (Fireflies) spends each job waiting on the remote side, holding a slot for up to an
    # hour, so it gets its own, larger limit; otherwise 4 slow transcripts stall the whole queue.
    slots = settings.fireflies_concurrency if getattr(provider, "remote", False) else settings.concurrency
    running: set[Future] = set()
    idle = 1.0
    with ThreadPoolExecutor(max_workers=slots, thread_name_prefix="job") as pool:
        while not stopping or running:
            free = min(slots - len(running), CLAIM_MAX)
            jobs: list[dict] = []
            if free > 0 and not stopping:
                try:
                    jobs = api.claim(free)
                except Exception:
                    log.exception("claim failed")
            for job in jobs:
                running.add(pool.submit(_safe_process, api, provider, job, settings.language))
            if jobs:
                idle = 1.0
            if running:
                # Wake when any job finishes (or periodically to top up free slots).
                done, _ = wait(running, timeout=idle if not jobs else 0.5, return_when=FIRST_COMPLETED)
                running -= done
            elif not jobs:
                time.sleep(idle)
                idle = min(idle * 2, settings.idle_max_sleep)
    if translator:
        translator.join()
    if summarizer:
        summarizer.join()
    if scorer:
        scorer.join()
    if briefer:
        briefer.join()
    if compressor:
        compressor.join()


def _sweep_loop(api: Api, provider, is_stopping) -> None:
    """Every few hours, delete transcripts a failed delete left in Fireflies."""
    while not is_stopping():
        try:
            n = provider.sweep_leftovers(api)
            if n:
                log.info("fireflies leftovers deleted", count=n)
        except Exception:
            log.exception("fireflies sweep failed")
        for _ in range(SWEEP_SECONDS):
            if is_stopping():
                return
            time.sleep(1)


def _safe_process(api: Api, provider: Provider, job: dict, language: str | None) -> None:
    try:
        process_job(api, provider, job, language)
    except Exception:
        # e.g. result POST failed after retries; the API reclaims the job later.
        log.exception("could not finish job", job_id=job.get("jobId"))


def main() -> None:
    structlog.configure(processors=[
        structlog.processors.add_log_level,
        structlog.processors.TimeStamper(fmt="iso"),
        structlog.processors.format_exc_info,
        structlog.processors.JSONRenderer(),
    ])
    load_dotenv()
    run(Settings.from_env())
