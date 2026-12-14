"""A repeated job ID must start at most one analysis, render or import.

The README promises that a repeated ``job_id`` returns the existing row and
never starts a second GPU input or fetches a link twice. The API runs in up to
two containers, so two submissions with the same ID can both read an absent
row before either writes ``queued``. ``_RacingDict`` reproduces that
interleaving: the second submission's reads see no row until it writes.

Neither Modal nor FastAPI is installed for the unit tests, so both are stubbed
with the few names ``app.py`` uses. ``_RacingDict.put`` follows
``modal.Dict.put(key, value, skip_if_exists=True)``, which the Modal server
applies atomically and which returns False when the key already exists.
"""

import asyncio
import json
import os
import sys
import time
import types
import unittest
from unittest import mock

from spawn_clipper.policy import (
    MAX_DURATION_MS,
    MAX_SOURCE_BYTES,
    OPENSHORTS_COMMIT,
    sign_request,
)

SECRET = "test-secret"
SIGNED = "https://account.r2.cloudflarestorage.com/bucket/object?X-Amz-Signature=abc"
# Each role gets its own signed URL: a PUT reusing another role's URL is
# refused, so successful jobs must not share one fixture URL across roles.
SOURCE_GET = "https://account.r2.cloudflarestorage.com/bucket/source?X-Amz-Signature=abc"
SUGGESTION_PUT = "https://account.r2.cloudflarestorage.com/bucket/suggestion?X-Amz-Signature=abc"
CLIP_PUT = "https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=abc"


class _RacingDict(dict):
    """A second API container whose reads ran before the first container wrote.

    Reads of a key in ``stale`` return no row until this container itself
    writes that key, as when both containers check for an existing row before
    either stores ``queued``.
    """

    def __init__(self):
        super().__init__()
        self.stale = set()

    def get(self, key, default=None):
        if key in self.stale:
            return default
        return super().get(key, default)

    def __setitem__(self, key, value):
        self.stale.discard(key)
        super().__setitem__(key, value)

    def put(self, key, value, *, skip_if_exists=False):
        self.stale.discard(key)
        if skip_if_exists and key in self:
            return False
        super().__setitem__(key, value)
        return True


class _Function:
    def __init__(self, fn):
        self.fn = fn
        self.spawned = []

    def spawn(self, payload):
        self.spawned.append(payload)
        return types.SimpleNamespace(object_id=f"fc-{len(self.spawned)}")


def _install_stubs():
    modal = types.ModuleType("modal")

    class _Image:
        def __getattr__(self, name):
            return lambda *args, **kwargs: self

    class _App:
        def __init__(self, *args, **kwargs):
            pass

        def function(self, *args, **kwargs):
            return _Function

    modal.App = _App
    modal.Image = _Image()
    modal.Dict = types.SimpleNamespace(from_name=lambda *args, **kwargs: _RacingDict())
    modal.Volume = types.SimpleNamespace(from_name=lambda *args, **kwargs: object())
    modal.Secret = types.SimpleNamespace(from_name=lambda *args, **kwargs: object())
    modal.FunctionCall = types.SimpleNamespace(from_id=lambda *args, **kwargs: mock.Mock())
    modal.asgi_app = lambda *args, **kwargs: (lambda fn: fn)

    fastapi = types.ModuleType("fastapi")
    responses = types.ModuleType("fastapi.responses")

    class FastAPI:
        def __init__(self, *args, **kwargs):
            self.routes = {}

        def _route(self, method, path):
            def deco(fn):
                self.routes[(method, path)] = fn
                return fn

            return deco

        def post(self, path):
            return self._route("POST", path)

        def get(self, path):
            return self._route("GET", path)

    class JSONResponse:
        def __init__(self, content, status_code=200):
            self.content = content
            self.status_code = status_code

    fastapi.FastAPI = FastAPI
    fastapi.Request = object
    responses.JSONResponse = JSONResponse
    fastapi.responses = responses
    return {"modal": modal, "fastapi": fastapi, "fastapi.responses": responses}


class _Request:
    def __init__(self, path, body):
        timestamp = str(int(time.time()))
        self.method = "POST"
        self.url = types.SimpleNamespace(path=path)
        self.headers = {
            "x-spawn-timestamp": timestamp,
            "x-spawn-signature": sign_request(SECRET, timestamp, "POST", path, body),
        }
        self._body = body

    async def body(self):
        return self._body

    async def stream(self):
        yield self._body


def _job_body():
    return json.dumps({
        "job_id": "clipjob_abc",
        "source_get_url": SOURCE_GET,
        "suggestion_put_url": SUGGESTION_PUT,
        "render_clips": False,
        "clip_put_urls": [],
        "max_clips": 3,
        "aspect": "9:16",
        "source_sha256": "ab" * 32,
        "source_bytes": 2048,
        "duration_ms": 30_000,
        "openshorts_commit": OPENSHORTS_COMMIT,
    }).encode()


def _render_body():
    return json.dumps({
        "job_id": "clipjob_abc",
        "source_get_url": SOURCE_GET,
        "source_sha256": "ab" * 32,
        "source_bytes": 2048,
        "duration_ms": 30_000,
        "openshorts_commit": OPENSHORTS_COMMIT,
        "clips": [{"put_url": CLIP_PUT, "in_ms": 0, "out_ms": 5_000, "aspect": "9:16"}],
    }).encode()


def _import_body():
    return json.dumps({
        "job_id": "srcimport_abc",
        "source_url": "https://www.youtube.com/watch?v=iG9CE55wbtY",
        "put_url": SIGNED,
        "max_bytes": MAX_SOURCE_BYTES,
        "max_duration_ms": MAX_DURATION_MS,
    }).encode()


class RepeatedJobIdTest(unittest.TestCase):
    def setUp(self):
        sys.modules.pop("spawn_clipper.app", None)
        patcher = mock.patch.dict(sys.modules, _install_stubs())
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(sys.modules.pop, "spawn_clipper.app", None)
        env = mock.patch.dict(os.environ, {"SPAWN_CLIP_MODAL_SECRET": SECRET})
        env.start()
        self.addCleanup(env.stop)
        import spawn_clipper.app as app

        self.app = app
        self.routes = app.api.fn().routes

    def submit_twice(self, path, body, store, job_id):
        handler = self.routes[("POST", path)]
        first = asyncio.run(handler(_Request(path, body)))
        store.stale.add(job_id)
        second = asyncio.run(handler(_Request(path, body)))
        return [first, second]

    def assert_second_is_duplicate(self, responses):
        self.assertEqual([r.status_code for r in responses], [202, 202])
        self.assertNotIn("duplicate", responses[0].content)
        self.assertTrue(responses[1].content.get("duplicate"))
        self.assertEqual(responses[1].content["state"], "queued")

    def test_concurrent_analysis_submissions_start_one_gpu_run(self):
        responses = self.submit_twice("/v1/jobs", _job_body(), self.app.jobs, "clipjob_abc")
        self.assertEqual(len(self.app.process.spawned), 1)
        self.assert_second_is_duplicate(responses)

    def test_concurrent_render_submissions_start_one_gpu_run(self):
        responses = self.submit_twice("/v1/renders", _render_body(), self.app.jobs, "clipjob_abc")
        self.assertEqual(len(self.app.process_render.spawned), 1)
        self.assert_second_is_duplicate(responses)

    def test_concurrent_import_submissions_fetch_the_link_once(self):
        responses = self.submit_twice("/v1/imports", _import_body(), self.app.imports, "srcimport_abc")
        self.assertEqual(len(self.app.process_import.spawned), 1)
        self.assert_second_is_duplicate(responses)
        self.assertEqual(self.app.imports.get("call:srcimport_abc"), "fc-1")

    def test_a_finished_job_is_returned_without_a_new_run(self):
        self.app.jobs["clipjob_abc"] = {"state": "succeeded", "suggestion_sha256": "cd" * 32, "error": None}
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](_Request("/v1/jobs", _job_body())))
        self.assertEqual(self.app.process.spawned, [])
        self.assertTrue(response.content["duplicate"])
        self.assertEqual(response.content["state"], "succeeded")

    def test_a_malformed_url_is_refused_with_422(self):
        cases = [
            ("/v1/jobs", _job_body, "source_get_url", "URL_INGEST_DISABLED"),
            ("/v1/renders", _render_body, "source_get_url", "URL_INGEST_DISABLED"),
            ("/v1/imports", _import_body, "source_url", "IMPORT_URL_INVALID"),
            ("/v1/imports", _import_body, "put_url", "URL_INGEST_DISABLED"),
        ]
        for path, make_body, field, code in cases:
            with self.subTest(path=path, field=field):
                payload = json.loads(make_body())
                payload[field] = "https://["
                body = json.dumps(payload).encode()
                response = asyncio.run(self.routes[("POST", path)](_Request(path, body)))
                self.assertEqual(response.status_code, 422)
                self.assertEqual(response.content, {"error": code})
        payload = json.loads(_render_body())
        payload["clips"][0]["put_url"] = "https://["
        body = json.dumps(payload).encode()
        response = asyncio.run(self.routes[("POST", "/v1/renders")](_Request("/v1/renders", body)))
        self.assertEqual(response.status_code, 422)
        self.assertEqual(response.content, {"error": "URL_INGEST_DISABLED"})

    def test_cancelled_record_without_row_blocks_resubmission_and_agrees_with_cancel(self):
        self.app.cancelled["clipjob_abc"] = True
        for path, body, spawned in (
            ("/v1/jobs", _job_body(), self.app.process.spawned),
            ("/v1/renders", _render_body(), self.app.process_render.spawned),
        ):
            with self.subTest(path=path):
                response = asyncio.run(self.routes[("POST", path)](_Request(path, body)))
                self.assertEqual(response.status_code, 202)
                self.assertTrue(response.content.get("duplicate"))
                self.assertEqual(response.content["state"], "failed")
                self.assertEqual(response.content["error"], "CANCELLED")
                self.assertEqual(spawned, [])
                self.assertNotIn("clipjob_abc", self.app.jobs)
        cancel_resp = asyncio.run(
            self.routes[("POST", "/v1/jobs/{job_id}/cancel")](
                "clipjob_abc", _Request("/v1/jobs/clipjob_abc/cancel", b"")
            )
        )
        self.assertEqual(cancel_resp.status_code, 200)
        self.assertEqual(cancel_resp.content["state"], "failed")
        self.assertEqual(cancel_resp.content["error"], "CANCELLED")

    def _record_stops(self):
        stopped = []

        def from_id(call_id):
            return types.SimpleNamespace(cancel=lambda: stopped.append(call_id))

        patcher = mock.patch.object(
            self.app.modal, "FunctionCall", types.SimpleNamespace(from_id=from_id)
        )
        patcher.start()
        self.addCleanup(patcher.stop)
        return stopped

    def _cancel(self, job_id="clipjob_abc"):
        return asyncio.run(
            self.routes[("POST", "/v1/jobs/{job_id}/cancel")](
                job_id, _Request(f"/v1/jobs/{job_id}/cancel", b"")
            )
        )

    def test_cancelling_an_analysis_or_render_job_stops_the_gpu_call(self):
        # The import cancel already stops its Modal call; a clip job cancel
        # only marked the row, so the GPU worker kept running (up to the
        # 20-minute timeout, holding the single-container queue) and still
        # uploaded its result after the cancellation was acknowledged.
        for path, body in (("/v1/jobs", _job_body()), ("/v1/renders", _render_body())):
            with self.subTest(path=path):
                stopped = self._record_stops()
                asyncio.run(self.routes[("POST", path)](_Request(path, body)))
                self.assertEqual(self.app.jobs.get("call:clipjob_abc"), "fc-1")
                response = self._cancel()
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content["error"], "CANCELLED")
                self.assertEqual(stopped, ["fc-1"])
                # Reset for the next subTest: a fresh claim needs a fresh row.
                self.app.jobs.clear()
                self.app.cancelled.clear()
                self.app.process.spawned.clear()
                self.app.process_render.spawned.clear()

    def test_cancel_during_spawn_is_stopped_once_the_call_is_published(self):
        # Cancel wins after the claim but before spawn returns, so the
        # cancel route cannot see a call id yet; the create route must stop
        # the call it just spawned instead of leaving it running.
        stopped = self._record_stops()

        def spawn_then_cancel(payload):
            self.app.cancelled[payload["job_id"]] = True
            self.app.jobs[payload["job_id"]] = {"state": "failed", "error": "CANCELLED"}
            return types.SimpleNamespace(object_id="fc-race")

        with mock.patch.object(self.app.process, "spawn", side_effect=spawn_then_cancel):
            response = asyncio.run(
                self.routes[("POST", "/v1/jobs")](_Request("/v1/jobs", _job_body()))
            )
        self.assertEqual(response.content["error"], "CANCELLED")
        self.assertEqual(stopped, ["fc-race"])

    def test_repeat_import_cancel_retries_the_call_stop(self):
        # The stop is best-effort and swallows failures, so a repeat
        # cancel must retry it, as the job cancel does. Gating the stop
        # on winning the terminal record meant the second cancel -- the
        # only retry a caller has -- never stopped a still-running
        # import, which then ran to its timeout uploading an unwanted
        # result.
        stopped = self._record_stops()
        asyncio.run(self.routes[("POST", "/v1/imports")](_Request("/v1/imports", _import_body())))
        cancel = self.routes[("POST", "/v1/imports/{job_id}/cancel")]
        for _ in range(2):
            response = asyncio.run(
                cancel("srcimport_abc", _Request("/v1/imports/srcimport_abc/cancel", b""))
            )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.content["error"], "CANCELLED")
        self.assertEqual(stopped, ["fc-1", "fc-1"])

    def test_cancelling_a_finished_job_does_not_stop_its_call(self):
        stopped = self._record_stops()
        asyncio.run(self.routes[("POST", "/v1/jobs")](_Request("/v1/jobs", _job_body())))
        self.app.jobs["clipjob_abc"] = {
            "state": "succeeded", "suggestion_sha256": "cd" * 32, "error": None,
        }
        response = self._cancel()
        self.assertEqual(response.content["state"], "succeeded")
        self.assertEqual(stopped, [])

    def test_repeat_import_cancel_recovers_after_a_provider_stop_failure(self):
        asyncio.run(self.routes[("POST", "/v1/imports")](_Request("/v1/imports", _import_body())))
        stop = mock.Mock(side_effect=[RuntimeError("temporary stop failure"), None])
        call = types.SimpleNamespace(cancel=stop)
        with mock.patch.object(self.app.modal.FunctionCall, "from_id", return_value=call) as lookup:
            for _ in range(2):
                response = asyncio.run(self.routes[("POST", "/v1/imports/{job_id}/cancel")](
                    "srcimport_abc", _Request("/v1/imports/srcimport_abc/cancel", b"")))
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.content["error"], "CANCELLED")
        self.assertEqual(stop.call_count, 2)
        self.assertEqual(lookup.call_args_list, [mock.call("fc-1"), mock.call("fc-1")])
        self.assertEqual(self.app.imports["terminal:srcimport_abc"], {"state": "failed", "error": "CANCELLED"})

    def test_repeat_import_cancel_preserves_finished_imports(self):
        for state, error in [("succeeded", None), ("failed", "IMPORT_FAILED")]:
            for retained_progress_row in [False, True]:
                with self.subTest(state=state, retained_progress_row=retained_progress_row):
                    self.app.imports.clear()
                    terminal = {"state": state, "error": error}
                    self.app.imports["srcimport_abc"] = terminal if retained_progress_row else {"state": "running", "error": None}
                    if not retained_progress_row:
                        self.app.imports["terminal:srcimport_abc"] = terminal
                    self.app.imports["call:srcimport_abc"] = "fc-finished"
                    with mock.patch.object(self.app.modal.FunctionCall, "from_id") as lookup:
                        for _ in range(2):
                            response = asyncio.run(self.routes[("POST", "/v1/imports/{job_id}/cancel")](
                                "srcimport_abc", _Request("/v1/imports/srcimport_abc/cancel", b"")))
                            self.assertEqual(response.status_code, 200)
                            self.assertEqual(response.content["state"], state)
                            self.assertEqual(response.content["error"], error)
                        lookup.assert_not_called()

    def test_cancelling_an_absent_import_does_not_stop_an_orphaned_call(self):
        self.app.imports["call:srcimport_absent"] = "fc-orphaned"
        with mock.patch.object(self.app.modal.FunctionCall, "from_id") as lookup:
            response = asyncio.run(self.routes[("POST", "/v1/imports/{job_id}/cancel")](
                "srcimport_absent", _Request("/v1/imports/srcimport_absent/cancel", b"")))
            self.assertEqual(response.status_code, 404)
            lookup.assert_not_called()


if __name__ == "__main__":
    unittest.main()
