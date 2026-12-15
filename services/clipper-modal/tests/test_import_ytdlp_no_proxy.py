"""Platform imports must not inherit a proxy from the environment.

The clipper README promises "No cookies, accounts, or proxies" for link
import, and every httpx path in importer.py passes ``trust_env=False``.
yt-dlp is the exception: with no ``proxy`` option it falls back to the
``HTTP_PROXY``/``HTTPS_PROXY``/``ALL_PROXY`` environment variables, and a
proxied fetch resolves the media hosts at the proxy, outside the
connect-time public-DNS guard. An empty string is yt-dlp's documented
direct-connection value, so the platform fetch must pass it explicitly.
"""
import os
import socket
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import MAX_DURATION_MS

PUBLIC = "93.184.216.34"


def _answers():
    return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (PUBLIC, 443))]


class FetchPlatformNoProxyTest(unittest.TestCase):
    def test_platform_fetch_disables_environment_proxy(self):
        captured = {}

        class _FakeYDL:
            def __init__(self, opts):
                captured.update(opts)

            def __enter__(self):
                return self

            def __exit__(self, *_exc):
                return False

            def extract_info(self, _url, download=False):
                return {"url": "https://cdn.example.com/video.mp4", "duration": 10}

            def process_info(self, _info):
                (Path(captured["paths"]["home"]) / "download.mp4").write_bytes(b"\x00" * 16)

        fake = types.ModuleType("yt_dlp")
        fake.YoutubeDL = _FakeYDL
        fake.utils = types.SimpleNamespace(DownloadError=RuntimeError)

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.dict(sys.modules, {"yt_dlp": fake}),
            mock.patch.dict(
                os.environ,
                {
                    "HTTP_PROXY": "http://proxy.example.com:3128",
                    "HTTPS_PROXY": "http://proxy.example.com:3128",
                    "ALL_PROXY": "socks5://proxy.example.com:1080",
                },
            ),
            mock.patch("socket.getaddrinfo", return_value=_answers()),
        ):
            fetched = importer._fetch_platform(
                "https://www.youtube.com/watch?v=abc",
                ("youtube",),
                Path(tmpdir),
                MAX_DURATION_MS,
            )

        self.assertEqual(fetched, Path(tmpdir) / "download.mp4")
        self.assertEqual(captured.get("proxy"), "")


if __name__ == "__main__":
    unittest.main()
