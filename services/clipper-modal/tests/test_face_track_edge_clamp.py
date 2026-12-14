"""A face box extending past the frame edge keeps its visible centre."""
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner

FRAME = {"width": 1920, "height": 1080}


def attach(box):
    capture = types.SimpleNamespace(
        # The decoded sample is at the midpoint of the 0-2000 ms clip.
        get=lambda prop: 1000 if prop == cv2.CAP_PROP_POS_MSEC else 30,
        set=lambda *_: True,
        read=lambda: (True, object()), release=lambda: None,
    )
    cv2 = types.SimpleNamespace(
        VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_MSEC=0)
    main = types.SimpleNamespace(
        detect_face_candidates=lambda _: [{"score": 1, "box": box}])
    clip = {
        "in_ms": 0, "out_ms": 2000, "aspect": "9:16",
        "face_track": None, "crop": runner._center_crop(FRAME, "9:16"),
    }
    with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
        runner._attach_face_tracks(Path("source.mp4"), [clip], FRAME)
    return clip


class FaceTrackEdgeClampTest(unittest.TestCase):
    def test_face_half_out_of_frame_clamps_as_an_interval(self):
        # Box spans x in [-192, 192] and y in [864, 1296] of a 1920x1080
        # frame: the visible part is x 0..0.1, y 0.8..1.0. Clamping origin
        # and size separately reported width 0.2 / height 0.4, shifting
        # the centre (and the crop) away from the edge.
        clip = attach((-192, 864, 384, 432))
        track = clip["face_track"][0]
        self.assertEqual(track["x"], 0)
        self.assertAlmostEqual(track["width"], 192 / 1920)
        self.assertAlmostEqual(track["y"], 864 / 1080)
        self.assertAlmostEqual(track["height"], 216 / 1080)
        # Centre x is 0.05, inside half the 9:16 strip, so the crop sits
        # flush against the left edge instead of following a phantom centre.
        self.assertEqual(clip["crop"]["x"], 0)

    def test_face_inside_frame_is_unchanged(self):
        clip = attach((570, 340, 300, 400))
        track = clip["face_track"][0]
        self.assertAlmostEqual(track["x"], 570 / 1920)
        self.assertAlmostEqual(track["y"], 340 / 1080)
        self.assertAlmostEqual(track["width"], 300 / 1920)
        self.assertAlmostEqual(track["height"], 400 / 1080)

    def test_top_right_edge_clamps_to_the_visible_intersection(self):
        clip = attach((1728, -108, 384, 216))
        track = clip["face_track"][0]
        self.assertAlmostEqual(track["x"], 0.9)
        self.assertAlmostEqual(track["width"], 0.1)
        self.assertEqual(track["y"], 0)
        self.assertAlmostEqual(track["height"], 0.1)
        self.assertAlmostEqual(clip["crop"]["x"], 1 - clip["crop"]["width"])

    def test_empty_intersections_keep_the_fallback_crop(self):
        for box in (
            (1920, 100, 100, 100), (-100, 100, 100, 100),
            (100, -100, 100, 100), (100, 1080, 100, 100),
            (100, 100, 0, 100), (100, 100, 100, 0),
            (100, 100, -20, 100), (100, 100, 100, -20),
        ):
            with self.subTest(box=box):
                clip = attach(box)
                self.assertIsNone(clip["face_track"])
                self.assertEqual(clip["crop"], runner._center_crop(FRAME, "9:16"))


if __name__ == "__main__":
    unittest.main()
