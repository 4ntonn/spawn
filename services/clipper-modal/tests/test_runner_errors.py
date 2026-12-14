import hashlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from spawn_clipper import runner
from spawn_clipper.policy import PolicyError, assert_direct_source_url


class DirectUrlAndRunnerErrorsTest(unittest.TestCase):
    def test_direct_source_url_rejects_control_chars_spaces_and_empty_userinfo(self):
        for bad in (
            "https://r2.example.com/source\n",
            "https://r2.example.com/source bad",
            "https://@r2.example.com/source",
            "https://r2.example.com/source\x7f",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(PolicyError) as caught:
                    assert_direct_source_url(bad)
                self.assertEqual(caught.exception.code, "URL_INGEST_DISABLED")

    def test_download_maps_httpx_error_to_source_fetch_failed(self):
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(runner, "pinned_target", return_value=("https://93.184.216.34/source.mp4", "r2.example.com")),
            mock.patch.object(httpx.Client, "send", side_effect=httpx.ConnectError("reset")),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._download("https://r2.example.com/source.mp4", Path(tmpdir) / "s.mp4", 10, "0" * 64)
            self.assertEqual(caught.exception.code, "SOURCE_FETCH_FAILED")

    def test_put_maps_httpx_error_to_suggestion_upload_failed(self):
        with (
            mock.patch.object(runner, "pinned_target", return_value=("https://93.184.216.34/out.json", "r2.example.com")),
            mock.patch.object(httpx.Client, "send", side_effect=httpx.ReadTimeout("timeout")),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._put("https://r2.example.com/out.json", b"{}", "application/json")
            self.assertEqual(caught.exception.code, "SUGGESTION_UPLOAD_FAILED")

    def test_manual_encode_and_probes_bound_subprocess_time(self):
        # The auto/contain encodes already run ffmpeg with timeout=180;
        # the manual encode (the default framing) and the ffprobe calls
        # had no timeout, so a hung ffmpeg/ffprobe held the single GPU
        # container until Modal's 20-minute function timeout killed it
        # with the job row still "running".
        with tempfile.TemporaryDirectory() as tmpdir:
            clip = {"in_ms": 0, "out_ms": 2000, "aspect": "9:16",
                    "framing": "manual", "captions": []}
            with mock.patch.object(runner.subprocess, "run") as run:
                runner._encode_vertical(
                    Path(tmpdir) / "source.mp4", Path(tmpdir) / "out.mp4",
                    clip, 720, 1280)
            self.assertEqual(run.call_args.kwargs.get("timeout"), 180)

        with mock.patch.object(
            runner.subprocess, "run",
            side_effect=subprocess.TimeoutExpired("ffprobe", 30),
        ) as run:
            with self.assertRaises(PolicyError) as caught:
                runner._probe_size(Path("hung.mp4"))
            self.assertEqual(caught.exception.code, "RENDER_FAILED")
            self.assertIn("timeout", run.call_args.kwargs)
            # Sample-aspect probing is best-effort: a hung ffprobe falls
            # back to square pixels instead of hanging the suggestion job.
            self.assertEqual(runner._sample_aspect_ratio(Path("hung.mp4")), 1.0)

    def test_probe_size_maps_non_integer_dimensions_to_render_failed(self):
        fake = subprocess.CompletedProcess(
            args=["ffprobe"], returncode=0, stdout='{"streams": [{"width": "N/A", "height": "N/A"}]}', stderr="")
        with mock.patch.object(subprocess, "run", return_value=fake):
            with self.assertRaises(PolicyError) as caught:
                runner._probe_size(Path("corrupt.mp4"))
            self.assertEqual(caught.exception.code, "RENDER_FAILED")


def _phone_recording(directory: Path, rotation: int) -> Path:
    """A phone-style file: landscape frames plus the display matrix ffmpeg applies on decode.

    The upright picture is 540x960 with a red band at the left edge and a blue
    band at the right edge, so a crop mapped onto the wrong frame orientation
    changes the rendered pixels.
    """
    upright, stored = directory / "upright.mp4", directory / "stored.mp4"
    if not stored.exists():
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
            "color=c=black:s=540x960:r=15:d=3,drawbox=x=0:y=0:w=40:h=960:color=red:t=fill,"
            "drawbox=x=500:y=0:w=40:h=960:color=blue:t=fill",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=3", "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(upright),
        ], check=True, capture_output=True)
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", "-i", str(upright), "-vf", "transpose=1",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", str(stored),
        ], check=True, capture_output=True)
    tagged = directory / f"phone-{rotation}.mp4"
    # An input option since FFmpeg 6, which Ubuntu 24.04 (CI) ships.
    if subprocess.run(["ffmpeg", "-v", "error", "-y", "-display_rotation", str(rotation), "-i", str(stored),
                       "-c", "copy", str(tagged)], capture_output=True).returncode != 0:
        raise unittest.SkipTest("FFmpeg 6 or newer is required to tag a display matrix")
    return tagged


def _frame_pixels(path: Path):
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
        "-of", "json", str(path)]))["streams"]
    width, height = streams[0]["width"], streams[0]["height"]
    raw = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", "1", "-i", str(path),
                                   "-frames:v", "1", "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    return width, height, lambda x, y: tuple(raw[(y * width + x) * 3:(y * width + x) * 3 + 3])


def _is_red(pixel): return pixel[0] > 150 and max(pixel[1:]) < 80
def _is_blue(pixel): return pixel[2] > 150 and max(pixel[:2]) < 80
def _is_black(pixel): return max(pixel) < 40


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class RotatedSourceRenderTest(unittest.TestCase):
    """On base, ffprobe's CSV line for a stream with side data ends in a section
    separator (``960x540x``), so ``_probe_size`` raised RENDER_FAILED and every
    render of a phone recording failed before cutting a single clip."""

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls._tmp.cleanup)
        cls.directory = Path(cls._tmp.name)
        cls.phone = _phone_recording(cls.directory, 90)

    def test_probe_size_reports_the_frame_ffmpeg_decodes(self):
        self.assertEqual(runner._probe_size(self.phone), (540, 960))
        # A 180-degree tag keeps the stored width and height.
        self.assertEqual(runner._probe_size(_phone_recording(self.directory, 180)), (960, 540))
        # Without side data the stored size is the decoded size.
        self.assertEqual(runner._probe_size(self.directory / "stored.mp4"), (960, 540))

    def test_frame_already_uses_opencv_display_orientation(self):
        try:
            import cv2
        except ImportError:
            self.skipTest("OpenCV required for the analysis-frame path")
        for rotation, expected in [(90,(540,960)),(270,(540,960)),(180,(960,540))]:
            path = self.phone if rotation == 90 else _phone_recording(self.directory,rotation)
            frame = runner._frame(path)
            self.assertEqual(frame,{"width":expected[0],"height":expected[1]})
            self.assertEqual(expected,runner._probe_size(path))
            if rotation in (90,270):
                self.assertEqual(runner._center_crop(frame,"9:16")["width"],1)

    def test_render_chosen_renders_every_framing_mode_of_a_rotated_source(self):
        uploaded = {}

        def download(_url, dest, _expected_bytes, _expected_sha):
            dest.write_bytes(self.phone.read_bytes())

        def put(url, body, _content_type):
            uploaded[url.rsplit("/", 1)[-1]] = bytes(body)

        clips = [
            {"in_ms": 500, "out_ms": 2500, "aspect": "9:16", "framing": "manual",
             "put_url": "https://r2.example.com/bucket/full", "captions": [],
             "crop": {"x": 0, "y": 0, "width": 1, "height": 1}},
            {"in_ms": 500, "out_ms": 2500, "aspect": "9:16", "framing": "manual",
             "put_url": "https://r2.example.com/bucket/left", "captions": [],
             "crop": {"x": 0, "y": 0, "width": 0.5, "height": 1}},
            {"in_ms": 500, "out_ms": 2500, "aspect": "9:16", "framing": "contain",
             "put_url": "https://r2.example.com/bucket/contain", "captions": []},
        ]
        with mock.patch.object(runner, "_download", download), mock.patch.object(runner, "_put", put):
            result = runner.render_chosen({"job_id": "render_clipjob_rot", "source_get_url": "https://r2.example.com/bucket/source",
                                           "source_bytes": 1, "source_sha256": "0" * 64, "clips": clips})
        self.assertEqual([record["index"] for record in result["renders"]], [0, 1, 2])
        for record in result["renders"]:
            body = uploaded[["full", "left", "contain"][record["index"]]]
            self.assertEqual((record["bytes"], record["sha256"]), (len(body), hashlib.sha256(body).hexdigest()))
        for name, size in (("full", (720, 1280)), ("left", (720, 1280)), ("contain", (1080, 1920))):
            out = self.directory / f"{name}-out.mp4"
            out.write_bytes(uploaded[name])
            width, height, pixel = _frame_pixels(out)
            self.assertEqual((width, height), size)
            # The normalized crop maps onto the upright picture, not the stored landscape one.
            self.assertTrue(_is_red(pixel(10, height // 2)), f"{name}: left edge {pixel(10, height // 2)}")
            # The left-half crop excludes the blue band at the right edge.
            right_edge = _is_black if name == "left" else _is_blue
            self.assertTrue(right_edge(pixel(width - 10, height // 2)), f"{name}: right edge {pixel(width - 10, height // 2)}")
            self.assertTrue(_is_black(pixel(width // 2, 10)), f"{name}: top edge {pixel(width // 2, 10)}")


if __name__ == "__main__":
    unittest.main()
