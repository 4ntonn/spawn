"""The face-track sample must seek by time, not by a constant-frame-rate index."""
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner


class FaceTrackSeekTest(unittest.TestCase):
    def test_sample_seeks_to_the_clip_midpoint_by_time(self):
        # A variable-frame-rate source (phone/screen recording) has no single
        # fps that maps time to a frame index: seeking to midpoint*fps lands
        # outside the clip (or past EOF), yet the track is stamped t_ms=midpoint
        # and the 9:16 crop follows a face from the wrong moment.
        seeks = []
        capture = types.SimpleNamespace(
            get=lambda *_: 17.5,
            set=lambda prop, value: seeks.append((prop, value)),
            read=lambda: (True, object()),
            release=lambda: None,
        )
        cv2 = types.SimpleNamespace(
            VideoCapture=lambda _: capture, CAP_PROP_FPS=1,
            CAP_PROP_POS_FRAMES=2, CAP_PROP_POS_MSEC=3,
        )
        main = types.SimpleNamespace(
            detect_face_candidates=lambda _: [{"score": 1, "box": (570, 340, 300, 400)}])
        clip = {"in_ms": 14000, "out_ms": 16000, "aspect": "9:16"}
        with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
            runner._attach_face_tracks(Path("source.mp4"), [clip], {"width": 1440, "height": 1080})
        self.assertEqual(seeks, [(cv2.CAP_PROP_POS_MSEC, 15000)])
        self.assertEqual(clip["face_track"][0]["t_ms"], 15000)


if __name__ == "__main__":
    unittest.main()
