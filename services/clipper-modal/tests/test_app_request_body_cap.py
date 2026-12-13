"""POST bodies are capped while streaming, before signature verification.

The signature covers the whole body, so auth can only run after the body is
read. Reading it with ``request.body()`` first materialized an arbitrarily
large unauthenticated body in the API worker; the MAX_REQUEST_BYTES /
MAX_RENDER_REQUEST_BYTES checks in policy.py only ran afterwards, inside the
parsers. Each POST route now streams with its own cap and answers
413 REQUEST_TOO_LARGE as soon as the cap is exceeded, without consuming the
rest of the stream and without spawning anything. A body at exactly the cap
is still read whole, verified, and accepted as before.
"""

import asyncio
import os
import sys
import time
import types
import unittest
from unittest import mock

from spawn_clipper.policy import (
    MAX_RENDER_REQUEST_BYTES,
    MAX_REQUEST_BYTES,
    sign_request,
)
from test_app_job_claim import SECRET, _install_stubs, _job_body, _render_body


class _StreamingRequest:
    """A signed POST whose body arrives in chunks, counting what is read."""

    def __init__(self, path, chunks, *, signed=True, content_length=None):
        timestamp = str(int(time.time()))
        body = b"".join(chunks)
        self.method = "POST"
        self.url = types.SimpleNamespace(path=path)
        self.headers = {
            "x-spawn-timestamp": timestamp,
            "x-spawn-signature": (
                sign_request(SECRET, timestamp, "POST", path, body)
                if signed
                else "0" * 64
            ),
        }
        if content_length is not None:
            self.headers["content-length"] = str(content_length)
        self._chunks = chunks
        self.consumed = 0

    async def stream(self):
        for chunk in self._chunks:
            self.consumed += 1
            yield chunk


def _padded(body, size):
    """A valid JSON body padded with trailing whitespace to exactly ``size``."""
    assert len(body) <= size
    return body + b" " * (size - len(body))


class RequestBodyCapTest(unittest.TestCase):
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

    def test_oversize_stream_stops_at_the_cap_and_spawns_nothing(self):
        # Three 40_000-byte chunks against the 65_536 cap: the second chunk
        # crosses it, so the third must never be pulled from the stream.
        # Signed correctly over the whole body: the cap runs before auth,
        # because auth needs the body this refuses to materialize.
        chunks = [b"x" * 40_000] * 3
        request = _StreamingRequest("/v1/jobs", chunks)
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 2)
        self.assertEqual(self.app.process.spawned, [])
        self.assertEqual(dict(self.app.jobs), {})

    def test_oversize_unsigned_body_is_refused_before_auth(self):
        chunks = [b"x" * 40_000] * 3
        request = _StreamingRequest("/v1/imports", chunks, signed=False)
        response = asyncio.run(self.routes[("POST", "/v1/imports")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 2)
        self.assertEqual(self.app.process_import.spawned, [])

    def test_declared_content_length_past_the_cap_is_not_read_at_all(self):
        request = _StreamingRequest(
            "/v1/jobs", [b"x"], content_length=MAX_REQUEST_BYTES + 1
        )
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 0)
        self.assertEqual(self.app.process.spawned, [])

    def test_declared_content_length_with_leading_zeros_is_not_oversize(self):
        # Content-Length is 1*DIGIT, so leading zeros are valid and do not
        # change the value; the importer already strips them before the
        # same length comparison. A small body declared with enough
        # leading zeros to exceed the cap's digit count must be read and
        # accepted, while a truly oversize value stays refused unread.
        body = _job_body()
        declared = "0" * len(str(MAX_REQUEST_BYTES)) + str(len(body))
        request = _StreamingRequest("/v1/jobs", [body], content_length=declared)
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 202)
        self.assertEqual(len(self.app.process.spawned), 1)

        oversize = "000" + str(MAX_REQUEST_BYTES + 1)
        request = _StreamingRequest("/v1/jobs", [b"x"], content_length=oversize)
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 0)

    def test_empty_chunk_stream_is_bounded_by_chunk_count(self):
        # The byte cap never trips on empty chunks: total stays 0 however
        # many arrive, so an unauthenticated stream of them would be read
        # until the worker timeout instead of refused. More than limit + 1
        # chunks cannot carry a body within the cap without empty padding,
        # so the read stops there with the same 413 and spawns nothing.
        chunks = [b""] * (MAX_REQUEST_BYTES + 5) + [_job_body()]
        request = _StreamingRequest("/v1/jobs", chunks)
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, MAX_REQUEST_BYTES + 2)
        self.assertEqual(self.app.process.spawned, [])

    def test_body_at_exactly_the_cap_is_verified_and_accepted(self):
        body = _padded(_job_body(), MAX_REQUEST_BYTES)
        chunks = [body[:40_000], body[40_000:]]
        request = _StreamingRequest("/v1/jobs", chunks)
        response = asyncio.run(self.routes[("POST", "/v1/jobs")](request))
        self.assertEqual(response.status_code, 202)
        self.assertEqual(request.consumed, 2)
        self.assertEqual(len(self.app.process.spawned), 1)

    def test_render_route_keeps_its_larger_cap(self):
        # Past the 64 KiB job cap but inside the 256 KiB render cap: accepted.
        body = _padded(_render_body(), MAX_REQUEST_BYTES + 1)
        request = _StreamingRequest("/v1/renders", [body])
        response = asyncio.run(self.routes[("POST", "/v1/renders")](request))
        self.assertEqual(response.status_code, 202)
        self.assertEqual(len(self.app.process_render.spawned), 1)

        # Past the render cap the stream stops early, as on the other routes.
        chunks = [b"x" * 100_000] * 4
        request = _StreamingRequest("/v1/renders", chunks)
        response = asyncio.run(self.routes[("POST", "/v1/renders")](request))
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 3)
        self.assertEqual(len(self.app.process_render.spawned), 1)
        self.assertGreater(3 * 100_000, MAX_RENDER_REQUEST_BYTES)

    def test_oversize_cancel_body_is_refused_and_cancels_nothing(self):
        self.app.jobs["clipjob_abc"] = {
            "state": "queued",
            "suggestion_sha256": None,
            "error": None,
        }
        chunks = [b"x" * 40_000] * 3
        request = _StreamingRequest("/v1/jobs/clipjob_abc/cancel", chunks)
        response = asyncio.run(
            self.routes[("POST", "/v1/jobs/{job_id}/cancel")]("clipjob_abc", request)
        )
        self.assertEqual(response.status_code, 413)
        self.assertEqual(response.content, {"error": "REQUEST_TOO_LARGE"})
        self.assertEqual(request.consumed, 2)
        self.assertEqual(self.app.jobs["clipjob_abc"]["state"], "queued")
        self.assertNotIn("clipjob_abc", self.app.cancelled)


if __name__ == "__main__":
    unittest.main()
