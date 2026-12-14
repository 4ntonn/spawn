"""The face-track sample must be selected by its decoded presentation
timestamp, not by where a seek was aimed.

OpenCV's FFmpeg backend converts a CAP_PROP_POS_MSEC seek back to a frame
number with the average fps, so on a variable-frame-rate source the frame
actually decoded can sit seconds outside the clip while the track is
stamped with the clip midpoint.
"""
import importlib.util
import shutil
import subprocess
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner


class FakeVfrCapture:
    """Mimics the FFmpeg backend: a millisecond seek lands on frame
    int(seconds * average_fps + 0.5), whatever that frame's real PTS is.

    Frames: 10s at 5fps, then 10s at 30fps; average fps 17.5. The image
    handed back is the frame index, so a test can look up its true PTS.
    """

    def __init__(self):
        self.pts = [index * 200 for index in range(50)]
        self.pts += [10000 + index * 1000 / 30 for index in range(300)]
        self.position = 0
        self.seeks = 0

    def set(self, prop, value):
        self.seeks += 1
        self.position = int(value / 1000 * 17.5 + 0.5)
        return True

    def read(self):
        if self.position >= len(self.pts):
            return False, None
        image = self.position
        self.position += 1
        return True, image

    def get(self, prop):
        if prop == FakeCv2.CAP_PROP_POS_MSEC:
            return self.pts[self.position - 1] if self.position else 0
        return 17.5

    def release(self):
        pass


class FakeCv2:
    CAP_PROP_FPS = 1
    CAP_PROP_POS_FRAMES = 2
    CAP_PROP_POS_MSEC = 3

    def __init__(self, capture):
        self.capture = capture

    def VideoCapture(self, _path):
        return self.capture


def attach(capture, clip):
    seen = []
    main = types.SimpleNamespace(
        detect_face_candidates=lambda image: seen.append(image)
        or [{"score": 1, "box": (10, 10, 20, 20)}])
    with patch.dict("sys.modules", {"cv2": FakeCv2(capture), "main": main}):
        runner._attach_face_tracks(Path("source.mp4"), [clip], {"width": 128, "height": 96})
    return seen


class FaceTrackSeekTest(unittest.TestCase):
    def test_vfr_sample_is_the_frame_at_the_clip_midpoint(self):
        # Clip 4000-6000ms, midpoint 5000ms. Aiming a seek at 5000ms decodes
        # frame 88, whose real PTS is 11266.7ms: outside the clip, in the
        # fast section. Selection by decoded PTS must end on a frame from
        # the clip interval, at the midpoint within one frame interval.
        capture = FakeVfrCapture()
        clip = {"in_ms": 4000, "out_ms": 6000, "aspect": "9:16"}
        seen = attach(capture, clip)
        self.assertEqual(len(seen), 1)
        sampled_pts = capture.pts[seen[0]]
        self.assertGreaterEqual(sampled_pts, clip["in_ms"])
        self.assertLessEqual(sampled_pts, clip["out_ms"])
        self.assertLessEqual(abs(sampled_pts - 5000), 200)
        self.assertEqual(clip["face_track"][0]["t_ms"], 5000)
        self.assertLessEqual(capture.seeks, 20)

    def test_early_clip_still_samples_the_midpoint_frame(self):
        # Clip 0-2000ms: aiming at the 1000ms midpoint decodes a frame at
        # 3600ms, and the first bisection step lands at 1800ms, inside the
        # clip but four frame intervals past the midpoint. The search must
        # keep narrowing to the frame displayed at the midpoint.
        capture = FakeVfrCapture()
        clip = {"in_ms": 0, "out_ms": 2000, "aspect": "9:16"}
        seen = attach(capture, clip)
        self.assertEqual(len(seen), 1)
        self.assertLessEqual(abs(capture.pts[seen[0]] - 1000), 200)

    def test_no_frame_from_the_interval_keeps_the_fallback_crop(self):
        # A capture whose decoded PTS never enters the clip interval (here
        # every read reports the same late timestamp) must not attach a
        # face from another interval or overwrite the fallback crop.
        capture = types.SimpleNamespace(
            set=lambda *_: True,
            read=lambda: (True, object()),
            get=lambda *_: 11266.7,
            release=lambda: None,
        )
        fallback = {"x": 0.3, "y": 0, "width": 0.4, "height": 1}
        clip = {"in_ms": 4000, "out_ms": 6000, "aspect": "9:16",
                "crop": dict(fallback), "face_track": None}
        seen = attach(capture, clip)
        self.assertEqual(seen, [])
        self.assertIsNone(clip["face_track"])
        self.assertEqual(clip["crop"], fallback)


@unittest.skipUnless(shutil.which("ffmpeg") and importlib.util.find_spec("cv2"),
                     "needs ffmpeg and OpenCV for a real VFR decode")
class RealVfrDecodeTest(unittest.TestCase):
    def test_decoded_frame_comes_from_the_clip_interval(self):
        # 10s of red at 5fps, then 10s of blue at 30fps (average 17.5fps).
        # For a 4000-6000ms clip the sampled frame must be red; the old
        # seek-by-milliseconds decoded a blue frame at 11266.7ms.
        import cv2

        with tempfile.TemporaryDirectory() as work:
            source = Path(work) / "vfr.mp4"
            subprocess.run([
                "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                "-f", "lavfi", "-i", "color=c=red:size=128x96:rate=5:duration=10",
                "-f", "lavfi", "-i", "color=c=blue:size=128x96:rate=30:duration=10",
                "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]",
                "-fps_mode", "vfr", "-c:v", "libx264", "-preset", "ultrafast",
                "-crf", "18", "-g", "30", str(source),
            ], check=True, capture_output=True)
            seen = []
            main = types.SimpleNamespace(
                detect_face_candidates=lambda image: seen.append(image)
                or [{"score": 1, "box": (10, 10, 20, 20)}])
            clip = {"in_ms": 4000, "out_ms": 6000, "aspect": "9:16"}
            with patch.dict("sys.modules", {"main": main}):
                runner._attach_face_tracks(source, [clip], {"width": 128, "height": 96})
        self.assertEqual(len(seen), 1)
        blue, _green, red, _alpha = cv2.mean(seen[0])
        self.assertGreater(red, 200)
        self.assertLess(blue, 64)
        self.assertEqual(clip["face_track"][0]["t_ms"], 5000)


if __name__ == "__main__":
    unittest.main()
