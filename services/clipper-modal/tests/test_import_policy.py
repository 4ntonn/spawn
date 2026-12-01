import json
import unittest

from spawn_clipper.policy import (
    MAX_DURATION_MS,
    MAX_SOURCE_BYTES,
    PolicyError,
    assert_direct_source_url,
    assert_public_addresses,
    classify_import_url,
    parse_import_request,
)

PUT = "https://account.r2.cloudflarestorage.com/bucket/creator/source-imports/v1/srcimport_abc?X-Amz-Signature=def"


def _import(**overrides):
    body = {
        "job_id": "srcimport_abc",
        "source_url": "https://www.youtube.com/watch?v=iG9CE55wbtY",
        "put_url": PUT,
        "max_bytes": MAX_SOURCE_BYTES,
        "max_duration_ms": MAX_DURATION_MS,
    }
    body.update(overrides)
    return json.dumps(body).encode()


class ImportPolicyTest(unittest.TestCase):
    def code(self, fn, *args):
        with self.assertRaises(PolicyError) as caught:
            fn(*args)
        return caught.exception.code

    def test_platform_links_use_only_their_named_extractors(self):
        cases = {
            "https://www.youtube.com/watch?v=abc": ("youtube", ("youtube",)),
            "https://youtu.be/abc": ("youtube", ("youtube",)),
            "https://www.twitch.tv/videos/123": ("twitch", ("twitch:vod", "twitch:clips")),
            "https://clips.twitch.tv/SomeClip": ("twitch", ("twitch:clips",)),
            "https://x.com/user/status/1": ("x", ("twitter",)),
            "https://twitter.com/user/status/1": ("x", ("twitter",)),
            "https://vimeo.com/123": ("vimeo", ("vimeo",)),
            "https://www.tiktok.com/@u/video/1": ("tiktok", ("tiktok",)),
            "https://vm.tiktok.com/ZM123/": ("tiktok", ("vm.tiktok", "tiktok")),
            "https://WWW.YOUTUBE.COM./watch?v=abc": ("youtube", ("youtube",)),
        }
        for url, (platform, extractors) in cases.items():
            self.assertEqual(classify_import_url(url), ("platform", platform, extractors), url)
        for kind, platform, extractors in [classify_import_url("https://cdn.example.com/talk.mp4")]:
            self.assertEqual((kind, platform, extractors), ("direct", "direct", ()))

    def test_ssrf_shapes_are_refused_before_any_fetch(self):
        invalid = [
            "http://www.youtube.com/watch?v=abc",
            "ftp://example.com/a.mp4",
            "https://user:pass@example.com/a.mp4",
            "https://example.com@127.0.0.1/a.mp4",
            "https://example.com:8443/a.mp4",
            "https://exa mple.com/a.mp4",
            "https://example.com/a.mp4\n",
            "https://" + "a" * 2050 + ".com/",
            "",
            None,
        ]
        for url in invalid:
            self.assertEqual(self.code(classify_import_url, url), "IMPORT_URL_INVALID", url)
        private = [
            "https://localhost/a.mp4",
            "https://127.0.0.1/a.mp4",
            "https://[::1]/a.mp4",
            "https://10.0.0.8/a.mp4",
            "https://169.254.169.254/latest/meta-data",
            "https://2130706433/a.mp4",
            "https://0x7f000001/a.mp4",
            "https://127.1/a.mp4",
            "https://8.8.8.8/a.mp4",
            "https://printer.local/a.mp4",
            "https://svc.internal/a.mp4",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://intranet/a.mp4",
            "https://foo.localhost/a.mp4",
            "https://-bad.example.com/a.mp4",
        ]
        for url in private:
            self.assertEqual(self.code(classify_import_url, url), "IMPORT_URL_PRIVATE", url)

    def test_resolved_addresses_must_all_be_global(self):
        assert_public_addresses(["93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"])
        for addresses in (
            ["93.184.216.34", "10.1.2.3"],
            ["127.0.0.1"],
            ["169.254.169.254"],
            ["::1"],
            ["fd00::1"],
            ["::ffff:127.0.0.1"],
            ["100.64.0.1"],
            ["0.0.0.0"],
            ["224.0.0.1"],
            ["not-an-ip"],
        ):
            self.assertEqual(self.code(assert_public_addresses, addresses), "IMPORT_URL_PRIVATE", addresses)
        self.assertEqual(self.code(assert_public_addresses, []), "IMPORT_FETCH_FAILED")

    def test_import_request_is_exact_and_bounded(self):
        self.assertEqual(parse_import_request(_import())["job_id"], "srcimport_abc")
        bad = [
            _import(job_id="clipjob_abc"),
            _import(max_bytes=MAX_SOURCE_BYTES + 1),
            _import(max_bytes=0),
            _import(max_bytes=True),
            _import(max_duration_ms=MAX_DURATION_MS + 1),
            _import(max_duration_ms="1800000"),
            _import(extra="x"),
            b"[]",
            b"{",
        ]
        for raw in bad:
            self.assertEqual(self.code(parse_import_request, raw), "REQUEST_INVALID", raw)
        self.assertEqual(self.code(parse_import_request, _import(source_url="https://127.0.0.1/a.mp4")), "IMPORT_URL_PRIVATE")
        # The signed upload target must be a direct object URL, never a platform or plain HTTP.
        self.assertEqual(self.code(parse_import_request, _import(put_url="https://www.youtube.com/upload")), "URL_INGEST_DISABLED")
        self.assertEqual(self.code(parse_import_request, _import(put_url="http://r2.example/x")), "URL_INGEST_DISABLED")

    def test_gpu_jobs_still_refuse_platform_links(self):
        # URL ingest is only the import function. Signed-object fields keep the old block.
        for url in ("https://www.youtube.com/watch?v=abc", "https://vimeo.com/1", "https://x.com/a/status/1"):
            self.assertEqual(self.code(assert_direct_source_url, url), "URL_INGEST_DISABLED")


    def test_fetch_platform_enforces_host_port_userinfo_and_format_dict_policy(self):
        import sys
        import tempfile
        import types
        from pathlib import Path
        from unittest import mock

        from spawn_clipper import importer

        for info, expected_code in (
            ({"url": "https://1.1.1.1/video.mp4"}, "IMPORT_URL_PRIVATE"),
            ({"url": "https://localhost./video.mp4"}, "IMPORT_URL_PRIVATE"),
            ({"url": "https://cdn.example.com:8443/video.mp4"}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"url": "https://@cdn.example.com/video.mp4"}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"url": "https://user:pass@cdn.example.com/video.mp4"}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"url": "https://[::1/video.mp4"}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"url": "https://cdn.example.com/video.mp4\n"}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"requested_formats": ["not-a-dict"]}, "IMPORT_FORMAT_UNSUPPORTED"),
            ({"requested_formats": "not-a-list"}, "IMPORT_FORMAT_UNSUPPORTED"),
        ):
            with self.subTest(info=info):
                processed = []

                class _FakeYDL:
                    def __init__(self, _opts):
                        pass

                    def __enter__(self):
                        return self

                    def __exit__(self, *_exc):
                        return False

                    def extract_info(self, _url, download=False):
                        return info

                    def process_info(self, _info):
                        processed.append(True)

                fake_yt_dlp = types.ModuleType("yt_dlp")
                fake_yt_dlp.YoutubeDL = _FakeYDL
                fake_yt_dlp.utils = types.SimpleNamespace(DownloadError=RuntimeError)
                with (
                    tempfile.TemporaryDirectory() as tmpdir,
                    mock.patch.dict(sys.modules, {"yt_dlp": fake_yt_dlp}),
                    mock.patch.object(importer, "resolve_public", return_value=["93.184.216.34"]),
                ):
                    with self.assertRaises(PolicyError) as caught:
                        importer._fetch_platform("https://www.youtube.com/watch?v=abc", ("youtube",), Path(tmpdir), MAX_DURATION_MS)
                    self.assertEqual(caught.exception.code, expected_code)
                    self.assertEqual(processed, [])


    def test_fit_maps_chosen_non_attached_pic_video_stream_index(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        from spawn_clipper import importer

        probe_with_cover = {
            "format": {"duration": "10.0"},
            "streams": [
                {"index": 0, "codec_type": "video", "codec_name": "mjpeg", "disposition": {"attached_pic": 1}},
                {"index": 1, "codec_type": "video", "codec_name": "h264", "disposition": {"attached_pic": 0}},
                {"index": 2, "codec_type": "audio", "codec_name": "aac"},
            ],
        }
        seen_args: list[list[str]] = []

        def fake_ffmpeg(args: list[str]) -> None:
            seen_args.append(args)
            Path(args[-1]).write_bytes(b"mp4-output")

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "_probe", return_value=probe_with_cover),
            mock.patch.object(importer, "_ffmpeg", side_effect=fake_ffmpeg),
        ):
            root = Path(tmpdir)
            source = root / "in.mp4"
            source.write_bytes(b"x" * 128)
            out = importer._fit(source, root, max_bytes=10_000_000, max_duration_ms=60_000)
            self.assertEqual(out, root / "copy.mp4")

        self.assertEqual(len(seen_args), 1)
        args = seen_args[0]
        mapped = [args[i + 1] for i in range(len(args) - 1) if args[i] == "-map"]
        self.assertEqual(mapped, ["0:1", "0:2"])


    def test_fit_falls_back_to_non_attached_pic_selector_without_stream_index(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        from spawn_clipper import importer

        probe_without_index = {
            "format": {"duration": "10.0"},
            "streams": [
                {"codec_type": "video", "codec_name": "h264", "disposition": {"attached_pic": 0}},
            ],
        }
        seen_args: list[list[str]] = []

        def fake_ffmpeg(args: list[str]) -> None:
            seen_args.append(args)
            Path(args[-1]).write_bytes(b"mp4-output")

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "_probe", return_value=probe_without_index),
            mock.patch.object(importer, "_ffmpeg", side_effect=fake_ffmpeg),
        ):
            root = Path(tmpdir)
            source = root / "in.mp4"
            source.write_bytes(b"x" * 128)
            importer._fit(source, root, max_bytes=10_000_000, max_duration_ms=60_000)

        self.assertEqual(len(seen_args), 1)
        args = seen_args[0]
        mapped = [args[i + 1] for i in range(len(args) - 1) if args[i] == "-map"]
        self.assertEqual(mapped, ["0:V:0"])



class ImporterHelpersTest(unittest.TestCase):
    def setUp(self):
        try:
            import httpx  # noqa: F401
        except ImportError:
            self.skipTest("httpx is installed in the Modal image, not required for policy tests")

    def test_bitrate_fits_the_byte_cap_or_refuses(self):
        from spawn_clipper.importer import video_bitrate_kbps

        rate = video_bitrate_kbps(MAX_SOURCE_BYTES, MAX_DURATION_MS, True)
        self.assertGreaterEqual(rate, 120)
        self.assertLessEqual((rate + 64) * 1000 / 8 * (MAX_DURATION_MS / 1000), MAX_SOURCE_BYTES)
        with self.assertRaises(PolicyError) as caught:
            video_bitrate_kbps(8 * 1024 * 1024, MAX_DURATION_MS, True)
        self.assertEqual(caught.exception.code, "IMPORT_TOO_LARGE")

    def test_submillisecond_probe_duration_is_rejected_before_bitrate_math(self):
        from spawn_clipper.importer import _duration_ms

        # A valid-but-tiny ffprobe duration rounds to 0 ms. That value flows
        # into video_bitrate_kbps, which divides by duration_ms and would
        # raise ZeroDivisionError instead of a clean policy refusal.
        with self.assertRaises(PolicyError) as caught:
            _duration_ms({"format": {"duration": "0.0004"}})
        self.assertEqual(caught.exception.code, "IMPORT_FORMAT_UNSUPPORTED")

    def test_live_playlists_and_overlong_videos_are_refused(self):
        from spawn_clipper.importer import _platform_error, check_platform_info

        check_platform_info({"duration": 1200, "live_status": "not_live"}, MAX_DURATION_MS)
        for info, code in (
            ({"_type": "playlist"}, "IMPORT_URL_UNSUPPORTED"),
            ({"is_live": True}, "IMPORT_LIVE_UNSUPPORTED"),
            ({"live_status": "is_upcoming"}, "IMPORT_LIVE_UNSUPPORTED"),
            ({"duration": 1801}, "IMPORT_TOO_LONG"),
        ):
            with self.assertRaises(PolicyError) as caught:
                check_platform_info(info, MAX_DURATION_MS)
            self.assertEqual(caught.exception.code, code)
        self.assertEqual(_platform_error("Sign in to confirm you're not a bot").code, "IMPORT_PLATFORM_REFUSED")
        self.assertEqual(_platform_error("Unsupported URL: https://x").code, "IMPORT_URL_UNSUPPORTED")
        self.assertEqual(_platform_error("This page has an image").code, "IMPORT_FETCH_FAILED")

    def test_fetch_direct_maps_send_http_error_to_policy_error(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        import httpx

        from spawn_clipper import importer

        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "resolve_public", return_value=["93.184.216.34"]),
            mock.patch.object(httpx.Client, "send", side_effect=httpx.ConnectError("connection reset")),
        ):
            with self.assertRaises(PolicyError) as caught:
                importer._fetch_direct("https://cdn.example.com/talk.mp4", Path(tmpdir) / "out.mp4")
            self.assertEqual(caught.exception.code, "IMPORT_FETCH_FAILED")

    def test_fetch_direct_refuses_malformed_redirect_location(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        import httpx

        from spawn_clipper import importer

        redirect_response = mock.MagicMock(status_code=302, headers={"location": "https://[::1"})
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "resolve_public", return_value=["93.184.216.34"]),
            mock.patch.object(httpx.Client, "send", return_value=redirect_response),
        ):
            with self.assertRaises(PolicyError) as caught:
                importer._fetch_direct("https://cdn.example.com/talk.mp4", Path(tmpdir) / "out.mp4")
            self.assertEqual(caught.exception.code, "IMPORT_URL_INVALID")
            redirect_response.close.assert_called_once()

    def test_fetch_direct_ignores_non_ascii_content_length_digits(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        import httpx

        from spawn_clipper import importer

        ok_response = mock.MagicMock(status_code=200, headers={"content-length": "\xb2"})
        ok_response.iter_bytes.return_value = [b"video-bytes"]
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(importer, "resolve_public", return_value=["93.184.216.34"]),
            mock.patch.object(httpx.Client, "send", return_value=ok_response),
        ):
            dest = Path(tmpdir) / "out.mp4"
            result = importer._fetch_direct("https://cdn.example.com/talk.mp4", dest)
            self.assertEqual(result, dest)
            self.assertEqual(dest.read_bytes(), b"video-bytes")
            ok_response.close.assert_called_once()

    def test_importer_probe_and_platform_duration_reject_bool_nan_and_non_dict(self):
        import math

        from spawn_clipper.importer import _duration_ms, _streams, check_platform_info

        for bad_duration in (True, False, math.nan, math.inf, -1, "120"):
            with self.subTest(duration=bad_duration):
                with self.assertRaises(PolicyError) as caught:
                    check_platform_info({"duration": bad_duration}, MAX_DURATION_MS)
                self.assertEqual(caught.exception.code, "IMPORT_FORMAT_UNSUPPORTED")

        for bad_probe in (None, [], {"format": "bad"}, {"format": {"duration": True}}, {"format": {"duration": False}}):
            with self.subTest(probe=bad_probe):
                with self.assertRaises(PolicyError) as caught:
                    _duration_ms(bad_probe)
                self.assertEqual(caught.exception.code, "IMPORT_FORMAT_UNSUPPORTED")

        self.assertEqual(_streams(None), (None, None))
        self.assertEqual(_streams({"streams": "bad"}), (None, None))
        video, audio = _streams({"streams": ["bad", {"codec_type": "video", "disposition": "bad"}, {"codec_type": "audio"}]})
        self.assertEqual(video, {"codec_type": "video", "disposition": "bad"})
        self.assertEqual(audio, {"codec_type": "audio"})


class FfmpegProtocolWhitelistTest(unittest.TestCase):
    """Every ffmpeg/ffprobe argv that reads imported media must pin
    -protocol_whitelist file,pipe so a playlist/manifest cannot make ffmpeg
    fetch network segments (SSRF) from the worker. Local file reads are not
    blocked: inputs are local paths by design, so `file` must stay allowed
    and a detected playlist can still reference other local media files."""

    def setUp(self):
        try:
            import httpx  # noqa: F401
        except ImportError:
            self.skipTest("httpx is installed in the Modal image, not required for policy tests")

    def assert_whitelisted_before_input(self, argv):
        self.assertIn("-protocol_whitelist", argv)
        at = argv.index("-protocol_whitelist")
        self.assertEqual(argv[at + 1], "file,pipe")
        if "-i" in argv:
            self.assertLess(at, argv.index("-i"))
        else:  # ffprobe takes the input as the last positional argument
            self.assertLess(at, len(argv) - 1)

    def test_importer_probe_and_ffmpeg_argv_are_whitelisted(self):
        from pathlib import Path
        from unittest import mock

        from spawn_clipper import importer

        done = mock.Mock(stdout=json.dumps({"format": {}, "streams": []}).encode(), returncode=0)
        with mock.patch.object(importer.subprocess, "run", return_value=done) as run:
            importer._probe(Path("download.mp4"))
        self.assert_whitelisted_before_input(list(run.call_args[0][0]))

        with mock.patch.object(importer.subprocess, "run", return_value=done) as run:
            importer._ffmpeg(["-i", "download.mp4", "-c", "copy", "out.mp4"])
        self.assert_whitelisted_before_input(list(run.call_args[0][0]))

    def test_runner_and_framing_argv_are_whitelisted(self):
        import tempfile
        from pathlib import Path
        from unittest import mock

        from spawn_clipper import framing, runner

        with mock.patch.object(framing.subprocess, "run") as run:
            framing._whole_frame(Path("source.mp4"), Path("out.mp4"))
        self.assert_whitelisted_before_input(list(run.call_args[0][0]))

        probe = mock.Mock(stdout="128x72", returncode=0)
        with mock.patch.object(runner.subprocess, "run", return_value=probe) as run:
            self.assertEqual(runner._probe_size(Path("source.mp4")), (128, 72))
        self.assert_whitelisted_before_input(list(run.call_args[0][0]))

        with tempfile.TemporaryDirectory() as tmp:
            output = Path(tmp) / "vertical.mp4"
            clip = {"in_ms": 0, "out_ms": 1000, "captions": [], "framing": "manual"}
            with mock.patch.object(runner.subprocess, "run") as run:
                runner._encode_vertical(Path("source.mp4"), output, clip, 128, 72)
        self.assert_whitelisted_before_input(list(run.call_args[0][0]))

    def test_probe_never_fetches_http_segments(self):
        import http.server
        import shutil
        import tempfile
        import threading
        from pathlib import Path

        if not shutil.which("ffprobe"):
            self.skipTest("ffprobe not available")
        from spawn_clipper.importer import _probe

        hits = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path)
                self.send_response(404)
                self.end_headers()

            def log_message(self, *args):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                playlist = Path(tmp) / "evil.m3u8"
                playlist.write_text(
                    "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:1\n"
                    f"#EXTINF:1.0,\nhttp://127.0.0.1:{server.server_address[1]}/seg.ts\n#EXT-X-ENDLIST\n"
                )
                with self.assertRaises(PolicyError):
                    _probe(playlist)
        finally:
            server.shutdown()
            server.server_close()
        self.assertEqual(hits, [])

    def test_probe_still_accepts_local_media(self):
        import shutil
        import subprocess
        import tempfile
        from pathlib import Path

        if not (shutil.which("ffmpeg") and shutil.which("ffprobe")):
            self.skipTest("ffmpeg/ffprobe not available")
        from spawn_clipper.importer import _probe

        with tempfile.TemporaryDirectory() as tmp:
            media = Path(tmp) / "clip.mp4"
            subprocess.run(
                ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=duration=1:size=128x72:rate=10",
                 "-c:v", "libx264", "-pix_fmt", "yuv420p", str(media)],
                check=True, capture_output=True, timeout=60,
            )
            probe = _probe(media)
        self.assertTrue(probe.get("streams"))


if __name__ == "__main__":
    unittest.main()
