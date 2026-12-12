"""A URL that cannot be encoded as UTF-8 is refused at admission, not in the worker."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from spawn_clipper import importer
from spawn_clipper.policy import (
    MAX_DURATION_MS,
    MAX_SOURCE_BYTES,
    OPENSHORTS_COMMIT,
    PolicyError,
    parse_import_request,
    parse_job_request,
    parse_render_request,
)

PUT = "https://account.r2.cloudflarestorage.com/bucket/object?X-Amz-Signature=abc"
# json.dumps writes the lone surrogate as the ASCII escape "\ud800", so every
# body below is valid UTF-8 on the wire and decodes back to the same string.
BROKEN = "https://cdn.example.com/talk\ud800.mp4"


def import_body(**overrides):
    body = {
        "job_id": "srcimport_abc",
        "source_url": "https://cdn.example.com/talk.mp4",
        "put_url": PUT,
        "max_bytes": MAX_SOURCE_BYTES,
        "max_duration_ms": MAX_DURATION_MS,
    }
    body.update(overrides)
    return json.dumps(body).encode()


def job_body(**overrides):
    body = {
        "job_id": "clipjob_abc", "source_get_url": PUT, "suggestion_put_url": PUT,
        "render_clips": False, "clip_put_urls": [], "max_clips": 3, "aspect": "9:16",
        "source_sha256": "ab" * 32, "source_bytes": 2048, "duration_ms": 30_000,
        "openshorts_commit": OPENSHORTS_COMMIT,
    }
    body.update(overrides)
    return json.dumps(body).encode()


def render_body(source=PUT, put=PUT):
    return json.dumps({
        "job_id": "clipjob_abc", "source_get_url": source, "source_sha256": "ab" * 32,
        "source_bytes": 2048, "duration_ms": 30_000, "openshorts_commit": OPENSHORTS_COMMIT,
        "clips": [{"put_url": put, "in_ms": 0, "out_ms": 5_000, "aspect": "9:16"}],
    }).encode()


class UrlUtf8Test(unittest.TestCase):
    def code(self, fn, *args):
        with self.assertRaises(PolicyError) as caught:
            fn(*args)
        return caught.exception.code

    def test_import_links_with_a_lone_surrogate_are_refused(self):
        self.assertEqual(self.code(parse_import_request, import_body(source_url=BROKEN)), "IMPORT_URL_INVALID")
        self.assertEqual(self.code(parse_import_request, import_body(put_url=BROKEN)), "URL_INGEST_DISABLED")
        # A real non-ASCII path stays a valid link; httpx percent-encodes it.
        self.assertEqual(parse_import_request(import_body(source_url="https://cdn.example.com/caf\u00e9.mp4"))["job_id"], "srcimport_abc")

    def test_gpu_object_urls_with_a_lone_surrogate_are_refused(self):
        for name, body in (
            ("job source", job_body(source_get_url=BROKEN)),
            ("job suggestion", job_body(suggestion_put_url=BROKEN)),
            ("render source", render_body(source=BROKEN)),
            ("render put", render_body(put=BROKEN)),
        ):
            parse = parse_render_request if name.startswith("render") else parse_job_request
            with self.subTest(name):
                self.assertEqual(self.code(parse, body), "URL_INGEST_DISABLED")

    def test_direct_fetch_refuses_before_building_the_request(self):
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "resolve_public", return_value=["93.184.216.34"]),
            mock.patch.object(httpx.Client, "send", side_effect=AssertionError("must not send")),
        ):
            self.assertEqual(self.code(importer._fetch_direct, BROKEN, Path(tmpdir) / "out"), "IMPORT_URL_INVALID")


if __name__ == "__main__":
    unittest.main()
