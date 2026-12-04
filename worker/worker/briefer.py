"""Next call plan jobs: the same loop as scores (live jobs now, backlog in one Message Batch, heartbeats, failure
usage reported toward the Claude monthly cap), with brief.py doing the work. The context comes with the claimed job."""

import structlog

from .brief import BriefError, brief_batch, brief_one
from .pii import mask_text
from .translator import Translator

log = structlog.get_logger()


def brief_payload(out: dict, usage: dict, default_model: str, batch: bool, mask: bool = False,
                  ctx: dict | None = None) -> dict:
    if mask:
        # Admin privacy setting: Aadhaar / card numbers never reach the database.
        out = {
            **out,
            "recap": mask_text(out["recap"]),
            "openItems": [{**o, "text": mask_text(o["text"])} for o in out["openItems"]],
            "opener": mask_text(out["opener"]),
            "talkingPoints": [mask_text(s) for s in out["talkingPoints"]],
            "avoid": [mask_text(s) for s in out["avoid"]],
            "goal": mask_text(out["goal"]),
        }
    return {
        **out,
        # Echoed from the context: the call the plan is up to date with, and how many calls it read.
        "basedOnCallId": (ctx or {}).get("basedOnCallId"),
        "callsUsed": len((ctx or {}).get("calls") or []),
        "model": usage.get("model") or default_model,
        "usage": {"inputTokens": usage.get("input_tokens", 0), "outputTokens": usage.get("output_tokens", 0),
                  "batch": batch},
    }


class Briefer(Translator):
    KIND = "brief"

    @property
    def model(self) -> str:
        return self.settings.brief_model

    def translate_live(self, job: dict) -> None:
        job_id = job["jobId"]
        self._hold(job_id)
        try:
            ctx = job.get("context")
            model = self.model_for(job)
            out, usage = brief_one(self.client, ctx, model, job.get("agentName"))
            self.api.post_brief(job_id, brief_payload(out, usage, model, False, bool(job.get("maskPii")), ctx))
            log.info("brief built", job_id=job_id, call_id=job["callId"], batch=False)
        except Exception as e:  # noqa: BLE001 - reported and retried by the API
            log.exception("brief failed", job_id=job_id)
            self._fail(job_id, e)
        finally:
            self._release(job_id)

    def translate_backlog(self, jobs: list[dict], batch_id: str | None = None) -> None:
        by_id = {job["jobId"]: job for job in jobs}
        model = self.batch_model(jobs)
        contexts = {job["jobId"]: job.get("context") for job in jobs}
        if not contexts:
            return
        try:
            results = brief_batch(self.client, contexts, model=model, poll_s=self.poll_s,
                                  **self._batch_opts(list(contexts), batch_id))
        except Exception as e:  # noqa: BLE001 - whole batch failed; every job is retried
            log.exception("brief batch failed", jobs=len(contexts))
            self._batch_failed(contexts, e)
            return
        for job_id in contexts:
            r = results.get(job_id, BriefError("missing from batch results"))
            if isinstance(r, Exception):
                self._fail(job_id, r)
                continue
            out, usage = r
            job = by_id[job_id]
            try:
                self.api.post_brief(job_id, brief_payload(out, usage, model, True, bool(job.get("maskPii")),
                                                          job.get("context")))
            except Exception:
                log.exception("could not post brief", job_id=job_id)
        log.info("brief batch done", jobs=len(contexts))
