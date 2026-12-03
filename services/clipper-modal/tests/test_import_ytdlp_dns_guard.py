"""The yt-dlp platform path checks DNS answers at connect time, not only up front.

yt-dlp resolves hosts and follows redirects inside its own HTTP stack, so a
host that was public when its format URLs were checked could still rebind to
a private address, or redirect to one, by the time the download connects.
The DNS guard in importer.py re-runs the public-address policy on every
resolution made while a platform fetch is in flight.
"""
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import MAX_DURATION_MS, PolicyError

PUBLIC = "93.184.216.34"
PUBLIC_V6 = "2606:2800:220:1:248:1893:25c8:1946"
PRIVATE = "10.0.0.5"


def answers(*addresses):
    return [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", (address, 443, 0, 0))
        if ":" in address
        else (socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))
        for address in addresses
    ]


class PublicDnsGuardTest(unittest.TestCase):
    def test_private_answer_is_refused_at_connect_time(self):
        with mock.patch("socket.getaddrinfo", return_value=answers(PRIVATE)):
            with importer._public_dns_guard():
                with self.assertRaises(PolicyError) as caught:
                    socket.getaddrinfo("cdn.example.com", 443, type=socket.SOCK_STREAM)
                self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")

    def test_mixed_answers_are_refused(self):
        with mock.patch("socket.getaddrinfo", return_value=answers(PUBLIC, PRIVATE)):
            with importer._public_dns_guard():
                with self.assertRaises(PolicyError) as caught:
                    socket.getaddrinfo("cdn.example.com", 443)
                self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")

    def test_public_answers_pass_through_unchanged(self):
        expected = answers(PUBLIC, PUBLIC_V6)
        with mock.patch("socket.getaddrinfo", return_value=expected):
            with importer._public_dns_guard():
                self.assertEqual(socket.getaddrinfo("cdn.example.com", 443), expected)

    def test_guard_restores_the_original_resolver(self):
        original = socket.getaddrinfo
        with importer._public_dns_guard():
            self.assertIsNot(socket.getaddrinfo, original)
            with importer._public_dns_guard():
                pass
            # The inner exit must not restore while the outer guard is active.
            self.assertIsNot(socket.getaddrinfo, original)
        self.assertIs(socket.getaddrinfo, original)

    def test_guard_is_released_when_the_fetch_fails(self):
        original = socket.getaddrinfo
        with self.assertRaises(PolicyError):
            with importer._public_dns_guard():
                raise PolicyError("IMPORT_FETCH_FAILED")
        self.assertIs(socket.getaddrinfo, original)


def _fake_yt_dlp(info, on_process=None, calls=None):
    class _FakeYDL:
        def __init__(self, _opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def extract_info(self, _url, download=False):
            if calls is not None:
                calls.append("extract")
            return info

        def process_info(self, _info):
            if calls is not None:
                calls.append("process")
            if on_process is not None:
                on_process()

    fake = types.ModuleType("yt_dlp")
    fake.YoutubeDL = _FakeYDL
    fake.utils = types.SimpleNamespace(DownloadError=RuntimeError)
    return fake


class FetchPlatformDnsTest(unittest.TestCase):
    URL = "https://www.youtube.com/watch?v=abc"
    INFO = {"url": "https://cdn.example.com/video.mp4", "duration": 10}

    def test_entry_host_resolving_private_is_refused_before_extraction(self):
        calls = []
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.dict(sys.modules, {"yt_dlp": _fake_yt_dlp(self.INFO, calls=calls)}),
            mock.patch("socket.getaddrinfo", return_value=answers(PRIVATE)),
        ):
            with self.assertRaises(PolicyError) as caught:
                importer._fetch_platform(self.URL, ("youtube",), Path(tmpdir), MAX_DURATION_MS)
            self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")
            self.assertEqual(calls, [])

    def test_download_time_resolution_to_private_is_refused(self):
        # Checks pass with public answers; by download time the same host
        # rebinds (or a redirect lands on a host that resolves) private.
        state = {"private": False}

        def resolve(_host, _port, *_args, **_kwargs):
            return answers(PRIVATE if state["private"] else PUBLIC)

        def download():
            state["private"] = True
            socket.getaddrinfo("cdn.example.com", 443, type=socket.SOCK_STREAM)

        calls = []
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.dict(sys.modules, {"yt_dlp": _fake_yt_dlp(self.INFO, on_process=download, calls=calls)}),
            mock.patch("socket.getaddrinfo", side_effect=resolve),
        ):
            with self.assertRaises(PolicyError) as caught:
                importer._fetch_platform(self.URL, ("youtube",), Path(tmpdir), MAX_DURATION_MS)
            self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")
            self.assertEqual(calls, ["extract", "process"])

    def test_public_platform_fetch_is_unaffected(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)

            def download():
                socket.getaddrinfo("cdn.example.com", 443, type=socket.SOCK_STREAM)
                (root / "download.mp4").write_bytes(b"\x00" * 16)

            with (
                mock.patch.dict(sys.modules, {"yt_dlp": _fake_yt_dlp(self.INFO, on_process=download)}),
                mock.patch("socket.getaddrinfo", return_value=answers(PUBLIC)),
            ):
                fetched = importer._fetch_platform(self.URL, ("youtube",), root, MAX_DURATION_MS)
            self.assertEqual(fetched, root / "download.mp4")


if __name__ == "__main__":
    unittest.main()
