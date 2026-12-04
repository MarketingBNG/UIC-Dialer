import json

import httpx
import respx

from test_brief import CTX, GOOD, client, reply
from worker.brief import parse_reply
from worker.briefer import Briefer, brief_payload
from worker.config import Settings
from worker.main import Api

ENV = {"WORKER_TOKEN": "w" * 40, "API_URL": "http://api.test", "WORKER_ID": "t1", "ANTHROPIC_API_KEY": "k",
       "TRANSLATE_BATCH_MAX": "2", "BRIEF_ENABLED": "true"}


class FakeApi:
    def __init__(self, jobs):
        self.jobs, self.claims, self.briefs, self.results = list(jobs), [], {}, {}

    def claim(self, limit, kinds=("transcribe",)):
        self.claims.append(tuple(kinds))
        taken, self.jobs = self.jobs[:limit], self.jobs[limit:]
        return taken

    def get_transcript(self, call_id):
        raise AssertionError("brief jobs never fetch a transcript")

    def post_brief(self, job_id, payload):
        self.briefs[job_id] = payload

    def post_result(self, job_id, payload):
        self.results[job_id] = payload

    def heartbeat(self, job_id):
        return True


def test_payload_masks_every_string_field():
    aadhaar = "2341 2341 2346"
    out = parse_reply(reply({**GOOD, "recap": f"Aadhaar {aadhaar}", "opener": f"Re {aadhaar}", "goal": f"Verify {aadhaar}",
                             "talkingPoints": [f"Check {aadhaar}", "b", "c"], "avoid": [f"Reading {aadhaar} aloud"],
                             "openItems": [{"text": f"Card {aadhaar}", "kind": "promise"}]}))
    p = brief_payload(out, {"model": "m", "input_tokens": 1, "output_tokens": 2}, "d", True, mask=True, ctx=CTX)
    assert aadhaar not in json.dumps(p)
    assert p["basedOnCallId"] == "c-1" and p["callsUsed"] == 2 and p["model"] == "m"
    assert p["usage"] == {"inputTokens": 1, "outputTokens": 2, "batch": True}
    plain = brief_payload(out, {"input_tokens": 1, "output_tokens": 2}, "d", False)
    assert aadhaar in plain["recap"] and plain["model"] == "d"


def test_briefer_claims_brief_jobs_and_posts_live_results():
    api = FakeApi([{"jobId": "j1", "callId": "c1", "priority": 10, "agentName": "Olga", "context": CTX}])
    b = Briefer(api, client(reply(GOOD)), Settings.from_env(ENV))
    assert b.tick() == 1
    assert api.claims[0] == ("brief",)
    assert api.briefs["j1"]["goal"] == "Book a meeting" and api.briefs["j1"]["callsUsed"] == 2


def test_briefer_failure_goes_through_fail_with_usage():
    api = FakeApi([{"jobId": "j1", "callId": "c1", "priority": 10, "context": CTX}])
    Briefer(api, client(reply("x"), reply("x")), Settings.from_env(ENV)).tick()
    r = api.results["j1"]
    assert r["ok"] is False and r["retryable"] is True and r["model"] == "claude-sonnet-5-5"
    assert r["usage"]["inputTokens"] == 200
    # No context (contact gone): failed without a Claude call.
    api = FakeApi([{"jobId": "j2", "callId": "c2", "priority": 10, "context": None}])
    Briefer(api, client(), Settings.from_env(ENV)).tick()
    assert api.results["j2"]["ok"] is False and "usage" not in api.results["j2"]


@respx.mock
def test_api_post_brief_ignores_lost_lock():
    api = Api(Settings.from_env(ENV))
    route = respx.post("http://api.test/internal/jobs/j1/brief").mock(return_value=httpx.Response(409))
    api.post_brief("j1", {"goal": "g"})
    assert json.loads(route.calls[0].request.content)["workerId"] == "t1"
