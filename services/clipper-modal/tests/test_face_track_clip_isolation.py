"""One clip's failed face sample must not strip face tracks from later clips."""
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner

FRAME = {"width": 1920, "height": 1080}


def make_clip(in_ms, out_ms):
    return {
        "in_ms": in_ms, "out_ms": out_ms, "aspect": "9:16",
        "face_track": None, "crop": runner._center_crop(FRAME, "9:16"),
    }


class FaceTrackClipIsolationTest(unittest.TestCase):
    def test_detector_failure_on_first_clip_still_tracks_second(self):
        capture = types.SimpleNamespace(
            get=lambda *_: 30, set=lambda *_: None,
            read=lambda: (True, object()), release=lambda: None,
        )
        cv2 = types.SimpleNamespace(
            VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_FRAMES=0)
        calls = []

        def detect(_image):
            calls.append(1)
            if len(calls) == 1:
                raise RuntimeError("detector failed on this frame")
            return [{"score": 1, "box": (570, 340, 300, 400)}]

        main = types.SimpleNamespace(detect_face_candidates=detect)
        clips = [make_clip(0, 2000), make_clip(4000, 6000)]
        with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
            runner._attach_face_tracks(Path("source.mp4"), clips, FRAME)

        # The failed clip keeps its fallback; the later clip is still sampled.
        self.assertIsNone(clips[0]["face_track"])
        self.assertEqual(clips[0]["crop"], runner._center_crop(FRAME, "9:16"))
        self.assertIsNotNone(clips[1]["face_track"])
        track = clips[1]["face_track"][0]
        self.assertAlmostEqual(track["x"], 570 / 1920)
        self.assertAlmostEqual(track["width"], 300 / 1920)


if __name__ == "__main__":
    unittest.main()
