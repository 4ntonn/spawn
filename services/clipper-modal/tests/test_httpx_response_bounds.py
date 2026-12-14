"""httpx response bodies must not be materialized past the clipper's caps.

The byte caps in the download paths only run on chunks httpx yields, and
httpx decodes Content-Encoding before yielding: with no chunk size a small
gzip body expands into one chunk far past the cap before any count check
runs. The PUT paths read only the status, so their bodies must not be read
at all (httpx.Client.send without stream=True reads the whole body).
"""

import hashlib
import socket
import tempfile
import unittest
from pathlib import Path
from unittest import mock

try:
    import httpx
except ImportError:  # pragma: no cover - httpx ships in the Modal image
    httpx = None

from spawn_clipper import importer, runner
from spawn_clipper.policy import PolicyError

PUBLIC = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("93.184.216.34", 443))]


def _response(status_code=200, headers=None, chunks=(b"data",)):
    response = mock.MagicMock(status_code=status_code, headers=headers or {})
    response.iter_bytes.return_value = list(chunks)
    return response


@unittest.skipIf(httpx is None, "httpx is installed in the Modal image")
class HttpxResponseBoundsTest(unittest.TestCase):
    def test_direct_import_refuses_encoded_body_before_reading_it(self):
        response = _response(headers={"content-encoding": "gzip"})
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch("socket.getaddrinfo", return_value=PUBLIC),
            mock.patch.object(httpx.Client, "send", return_value=response),
        ):
            with self.assertRaises(PolicyError) as caught:
                importer._fetch_direct(
                    "https://cdn.example.com/talk.mp4", Path(tmpdir) / "out.mp4"
                )
        self.assertEqual(caught.exception.code, "IMPORT_FETCH_FAILED")
        response.iter_bytes.assert_not_called()
        response.close.assert_called_once()

    def test_direct_import_reads_identity_body_in_bounded_chunks(self):
        response = _response(headers={"content-encoding": "identity"})
        captured = {}

        def fake_send(_client, request, stream=False):
            captured["request"] = request
            return response

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch("socket.getaddrinfo", return_value=PUBLIC),
            mock.patch.object(httpx.Client, "send", fake_send),
        ):
            dest = Path(tmpdir) / "out.mp4"
            importer._fetch_direct("https://cdn.example.com/talk.mp4", dest)
            self.assertEqual(dest.read_bytes(), b"data")
        self.assertEqual(
            captured["request"].headers["accept-encoding"], "identity"
        )
        response.iter_bytes.assert_called_once_with(65_536)

    def test_runner_download_refuses_encoded_body_before_reading_it(self):
        response = _response(headers={"content-encoding": "gzip"})
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch("socket.getaddrinfo", return_value=PUBLIC),
            mock.patch.object(httpx.Client, "send", return_value=response),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._download(
                    "https://r2.example.com/source.mp4",
                    Path(tmpdir) / "s.mp4",
                    4,
                    hashlib.sha256(b"data").hexdigest(),
                )
        self.assertEqual(caught.exception.code, "SOURCE_FETCH_FAILED")
        response.iter_bytes.assert_not_called()
        response.close.assert_called_once()

    def test_runner_download_reads_in_bounded_chunks(self):
        response = _response()
        captured = {}

        def fake_send(_client, request, stream=False):
            captured["request"] = request
            return response

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch("socket.getaddrinfo", return_value=PUBLIC),
            mock.patch.object(httpx.Client, "send", fake_send),
        ):
            dest = Path(tmpdir) / "s.mp4"
            runner._download(
                "https://r2.example.com/source.mp4",
                dest,
                4,
                hashlib.sha256(b"data").hexdigest(),
            )
            self.assertEqual(dest.read_bytes(), b"data")
        self.assertEqual(
            captured["request"].headers["accept-encoding"], "identity"
        )
        response.iter_bytes.assert_called_once_with(65_536)

    def test_put_paths_stream_and_close_without_reading_the_body(self):
        for put in ("runner", "importer"):
            with self.subTest(put=put):
                response = _response(status_code=204)
                captured = {}

                def fake_send(_client, request, stream=False):
                    captured["stream"] = stream
                    return response

                with (
                    tempfile.TemporaryDirectory() as tmpdir,
                    mock.patch("socket.getaddrinfo", return_value=PUBLIC),
                    mock.patch.object(httpx.Client, "send", fake_send),
                ):
                    if put == "runner":
                        runner._put(
                            "https://r2.example.com/out.json",
                            b"{}",
                            "application/json",
                        )
                    else:
                        media = Path(tmpdir) / "media.mp4"
                        media.write_bytes(b"data")
                        importer._put_file(
                            "https://r2.example.com/up.mp4", media, 4
                        )
                # stream=True is what stops httpx reading the whole
                # response body just to report its status.
                self.assertTrue(captured["stream"])
                response.close.assert_called_once()


if __name__ == "__main__":
    unittest.main()
