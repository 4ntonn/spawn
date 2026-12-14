"""Status reads must never be stored by a cache between SPAWN and the API.

SPAWN polls ``GET /v1/jobs/{job_id}`` and ``GET /v1/imports/{job_id}`` until
the row is terminal. The HMAC travels in ``x-spawn-*`` headers rather than
``Authorization``, so RFC 9111 section 3.5 does not keep a shared cache from
storing a 200 or 404 heuristically (section 4.2.2) and answering the next poll
with a stale ``queued`` or ``not_found``. Every status response, including the
refusals, is sent with ``Cache-Control: no-store``.
"""

import asyncio
import os
import sys
import time
import types
import unittest
from unittest import mock

from spawn_clipper.policy import sign_request
from test_app_job_claim import SECRET, _install_stubs


class _JSONResponse:
    def __init__(self, content, status_code=200, headers=None):
        self.content = content
        self.status_code = status_code
        self.headers = dict(headers or {})


class _Get:
    def __init__(self, path, signed=True):
        timestamp = str(int(time.time()))
        self.method = "GET"
        self.url = types.SimpleNamespace(path=path)
        self.headers = {
            "x-spawn-timestamp": timestamp,
            "x-spawn-signature": sign_request(SECRET, timestamp, "GET", path, b"")
            if signed
            else "0" * 64,
        }


class StatusNoStoreTest(unittest.TestCase):
    def setUp(self):
        sys.modules.pop("spawn_clipper.app", None)
        stubs = _install_stubs()
        stubs["fastapi.responses"].JSONResponse = _JSONResponse
        patcher = mock.patch.dict(sys.modules, stubs)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(sys.modules.pop, "spawn_clipper.app", None)
        env = mock.patch.dict(os.environ, {"SPAWN_CLIP_MODAL_SECRET": SECRET})
        env.start()
        self.addCleanup(env.stop)
        import spawn_clipper.app as app

        app.jobs["clipjob_abc"] = {"state": "queued", "suggestion_sha256": None, "error": None}
        app.jobs["call:clipjob_abc"] = "call-id-123"
        app.imports["srcimport_abc"] = {"state": "queued", "error": None}
        self.routes = app.api.fn().routes

    def get(self, route, path, signed=True):
        return asyncio.run(self.routes[("GET", route)](path.rsplit("/", 1)[1], _Get(path, signed)))

    def test_every_status_response_is_no_store(self):
        cases = [
            ("/v1/jobs/{job_id}", "/v1/jobs/clipjob_abc", True, 200),
            ("/v1/jobs/{job_id}", "/v1/jobs/clipjob_missing", True, 404),
            # The internal call-id key is not a job: 404, not a 500.
            ("/v1/jobs/{job_id}", "/v1/jobs/call:clipjob_abc", True, 404),
            ("/v1/jobs/{job_id}", "/v1/jobs/" + "c" * 161, True, 404),
            ("/v1/jobs/{job_id}", "/v1/jobs/clipjob_abc", False, 401),
            ("/v1/imports/{job_id}", "/v1/imports/srcimport_abc", True, 200),
            ("/v1/imports/{job_id}", "/v1/imports/srcimport_missing", True, 404),
            ("/v1/imports/{job_id}", "/v1/imports/clipjob_abc", True, 404),
            ("/v1/imports/{job_id}", "/v1/imports/srcimport_" + "c" * 151, True, 404),
            ("/v1/imports/{job_id}", "/v1/imports/srcimport_abc", False, 401),
        ]
        for route, path, signed, status in cases:
            with self.subTest(path=path, signed=signed):
                response = self.get(route, path, signed)
                self.assertEqual(response.status_code, status)
                self.assertEqual(response.headers.get("Cache-Control"), "no-store")


if __name__ == "__main__":
    unittest.main()
