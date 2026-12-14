"""A non-square-pixel (anamorphic) source is framed by its displayed size, not its stored pixels."""
import json
import shutil
import subprocess
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner


# The 9:16 centre strip of a 16:9 picture is this share of its displayed width.
STRIP = (9 / 16) / (16 / 9)
SQUARE = {"width": 1920, "height": 1080}
ANAMORPHIC = {"width": 1440, "height": 1080}
TALL = {"width": 1080, "height": 2400}


def anamorphic_source(path: Path) -> None:
    """1440x1080 stored, SAR 4:3. The marker is a 400x400 display-space square (300x400 stored)."""
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=1440x1080:r=15:d=4",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
        "-vf", "drawbox=x=570:y=340:w=300:h=400:color=red:t=fill,setsar=4/3",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(path),
    ], check=True, capture_output=True)


def video_stream(path: Path) -> dict:
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", str(path)]))["streams"][0]


def red_marker(path: Path) -> tuple[int, int]:
    """Width and height of the red marker in the stored pixel grid."""
    stream = video_stream(path)
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-ss", "1", "-i", str(path), "-frames:v", "1",
        "-pix_fmt", "rgb24", "-f", "rawvideo", "-"])
    xs, ys = [], []
    for i in range(0, len(raw), 3):
        if raw[i] > 128 and raw[i + 1] < 64 and raw[i + 2] < 64:
            xs.append((i // 3) % stream["width"])
            ys.append((i // 3) // stream["width"])
    return max(xs) - min(xs) + 1, max(ys) - min(ys) + 1


class DisplayAspectCropTest(unittest.TestCase):
    def test_center_crop_is_the_displayed_9_16_strip(self):
        self.assertAlmostEqual(runner._center_crop(SQUARE, "9:16")["width"], STRIP)
        self.assertAlmostEqual(runner._center_crop(ANAMORPHIC, "9:16", 4 / 3)["width"], STRIP)
        self.assertAlmostEqual(runner._center_crop({"width": 1080, "height": 1920}, "9:16")["width"], 1)
        # Stored pixels only: 1440x1080 without a sample aspect ratio stays a 4:3 picture.
        self.assertAlmostEqual(runner._center_crop(ANAMORPHIC, "9:16")["width"], (9 / 16) / (4 / 3))
        for frame in (SQUARE, ANAMORPHIC):
            self.assertEqual(runner._center_crop(frame, "16:9", 4 / 3), {"x": 0, "y": 0, "width": 1, "height": 1})
        self.assertIsNone(runner._center_crop(None, "9:16", 4 / 3))

    def test_face_track_crop_uses_the_displayed_width(self):
        # The decoded sample reports its PTS at the 1000ms clip midpoint.
        capture = types.SimpleNamespace(get=lambda prop: 1000 if prop == cv2.CAP_PROP_POS_MSEC else 30, set=lambda *_: True, read=lambda: (True, object()), release=lambda: None)
        # cv2 reports stored pixels; the box is 300x400 stored pixels at the centre of the grid.
        cv2 = types.SimpleNamespace(VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_MSEC=0)
        main = types.SimpleNamespace(detect_face_candidates=lambda _: [{"score": 1, "box": (570, 340, 300, 400)}])
        clip = {"in_ms": 0, "out_ms": 2000, "aspect": "9:16"}
        with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
            runner._attach_face_tracks(Path("source.mp4"), [clip], ANAMORPHIC, 4 / 3)
        self.assertEqual(clip["face_track"], [{"t_ms": 1000, "x": 570 / 1440, "y": 340 / 1080,
                                               "width": 300 / 1440, "height": 400 / 1080}])
        self.assertAlmostEqual(clip["crop"]["width"], STRIP)
        self.assertEqual(clip["crop"]["x"], (1 - STRIP) / 2)

    def test_a_picture_taller_than_9_16_keeps_its_width(self):
        # A 1080x2400 (9:20) phone recording: the 9:16 window is the full width
        # and the centre 80% of the height, not the whole squeezed frame.
        crop = runner._center_crop(TALL, "9:16")
        self.assertEqual((crop["x"], crop["width"]), (0, 1))
        self.assertAlmostEqual(crop["height"], 0.8)
        self.assertAlmostEqual(crop["y"], 0.1)
        capture = types.SimpleNamespace(get=lambda prop: 1000 if prop == cv2.CAP_PROP_POS_MSEC else 30, set=lambda *_: True, read=lambda: (True, object()), release=lambda: None)
        cv2 = types.SimpleNamespace(VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_MSEC=0)
        # A face near the top of the frame: the window follows it, inside the picture.
        main = types.SimpleNamespace(detect_face_candidates=lambda _: [{"score": 1, "box": (440, 120, 200, 240)}])
        clip = {"in_ms": 0, "out_ms": 2000, "aspect": "9:16"}
        with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
            runner._attach_face_tracks(Path("source.mp4"), [clip], TALL)
        self.assertEqual((clip["crop"]["x"], clip["crop"]["y"], clip["crop"]["width"]), (0, 0, 1))
        self.assertAlmostEqual(clip["crop"]["height"], 0.8)

    def test_sample_aspect_ratio_reads_the_stream_tag(self):
        fake = lambda stdout: types.SimpleNamespace(stdout=stdout, returncode=0)
        tagged = lambda value: json.dumps({"streams": [{"sample_aspect_ratio": value}]})
        for text, expected in ((tagged("4:3"), 4 / 3), (tagged("1:1"), 1), (tagged("2:1"), 2), (tagged("N/A"), 1),
                               (tagged("0:1"), 1), (tagged("1:2:3"), 1), (tagged(4), 1), ('{"streams": [{}]}', 1),
                               ('{"streams": []}', 1), ("", 1), ("4:3", 1), ("wide", 1),
                               # A 90/270-degree display matrix stands the stored pixels on end.
                               (json.dumps({"streams": [{"sample_aspect_ratio": "4:3",
                                                         "side_data_list": [{"rotation": -90}]}]}), 3 / 4),
                               (json.dumps({"streams": [{"sample_aspect_ratio": "4:3",
                                                         "side_data_list": [{"rotation": 180}]}]}), 4 / 3)):
            with self.subTest(stdout=text), patch.object(runner.subprocess, "run", return_value=fake(text)) as run:
                self.assertEqual(runner._sample_aspect_ratio(Path("source.mp4")), expected)
        argv = run.call_args[0][0]
        # Like the other probes: the downloaded file only, never a nested network protocol.
        self.assertEqual(argv[argv.index("-protocol_whitelist") + 1], "file,pipe")
        self.assertEqual(argv[-1], "source.mp4")


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class AnamorphicRenderTest(unittest.TestCase):
    def test_manual_render_delivers_a_square_pixel_9_16_frame(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            source = p / "source.mp4"
            anamorphic_source(source)
            self.assertEqual(video_stream(source)["sample_aspect_ratio"], "4:3")
            self.assertAlmostEqual(runner._sample_aspect_ratio(source), 4 / 3)
            crop = runner._center_crop(ANAMORPHIC, "9:16", runner._sample_aspect_ratio(source))
            out = p / "manual.mp4"
            runner._encode_vertical(source, out, {"in_ms": 500, "out_ms": 2500, "framing": "manual",
                "crop": crop, "captions": []}, 1440, 1080)
            stream = video_stream(out)
            self.assertEqual((stream["width"], stream["height"]), (720, 1280))
            self.assertEqual(stream["sample_aspect_ratio"], "1:1")
            self.assertEqual(stream["display_aspect_ratio"], "9:16")
            # The source's display-space square stays square: no hidden squeeze.
            width, height = red_marker(out)
            self.assertAlmostEqual(width, height, delta=height * .02)

    def test_manual_render_of_a_tall_source_keeps_its_proportions(self):
        # 432x960 is a 9:20 picture, taller than the 9:16 output. The marker
        # is a 120x120 square; the suggested crop must not squeeze it.
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            source = p / "source.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=432x960:r=15:d=4",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
                "-vf", "drawbox=x=156:y=420:w=120:h=120:color=red:t=fill",
                "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(source),
            ], check=True, capture_output=True)
            crop = runner._center_crop({"width": 432, "height": 960}, "9:16", runner._sample_aspect_ratio(source))
            out = p / "manual.mp4"
            runner._encode_vertical(source, out, {"in_ms": 500, "out_ms": 2500, "framing": "manual",
                "crop": crop, "captions": []}, 432, 960)
            stream = video_stream(out)
            self.assertEqual((stream["width"], stream["height"]), (720, 1280))
            width, height = red_marker(out)
            self.assertAlmostEqual(width, height, delta=height * .02)

    def test_sample_aspect_ratio_of_an_mpeg2_source(self):
        # HDV and XDCAM store MPEG-2, whose stream carries CPB properties side
        # data. ffprobe's CSV writer then printed "4:3," and the tag was lost.
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mov"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=black:s=1440x1080:r=25:d=1,setsar=4/3",
                "-c:v", "mpeg2video", "-b:v", "8M", str(source),
            ], check=True, capture_output=True)
            stream = video_stream(source)
            self.assertEqual((stream["codec_name"], stream["sample_aspect_ratio"]), ("mpeg2video", "4:3"))
            self.assertAlmostEqual(runner._sample_aspect_ratio(source), 4 / 3)
            crop = runner._center_crop(ANAMORPHIC, "9:16", runner._sample_aspect_ratio(source))
            self.assertAlmostEqual(crop["width"], STRIP)

    def test_sample_aspect_ratio_of_a_rotated_source(self):
        # cv2 measures the frame after the display matrix: 1440x1080 at 4:3
        # turned 90 degrees is a 1080x1440 frame of 3:4 pixels, a 9:16 picture.
        with tempfile.TemporaryDirectory() as d:
            stored, rotated = Path(d) / "stored.mp4", Path(d) / "rotated.mp4"
            anamorphic_source(stored)
            if subprocess.run(["ffmpeg", "-v", "error", "-y", "-display_rotation", "90", "-i", str(stored),
                               "-c", "copy", str(rotated)], capture_output=True).returncode != 0:
                self.skipTest("FFmpeg 6 or newer required for -display_rotation")
            self.assertAlmostEqual(runner._sample_aspect_ratio(rotated), 3 / 4)
            crop = runner._center_crop({"width": 1080, "height": 1440}, "9:16", runner._sample_aspect_ratio(rotated))
            self.assertAlmostEqual(crop["width"], 1)

    def test_manual_render_does_not_inherit_the_source_sample_aspect_ratio(self):
        # The fallback crop a clip carries when no suggestion supplied one.
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            source = p / "source.mp4"
            anamorphic_source(source)
            out = p / "manual.mp4"
            runner._encode_vertical(source, out, {"in_ms": 500, "out_ms": 2500, "framing": "manual",
                "captions": []}, 1440, 1080)
            stream = video_stream(out)
            self.assertEqual(stream["sample_aspect_ratio"], "1:1")
            self.assertEqual(stream["display_aspect_ratio"], "9:16")


if __name__ == "__main__":
    unittest.main()
