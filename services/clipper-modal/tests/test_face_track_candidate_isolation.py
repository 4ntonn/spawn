"""One malformed face candidate must not strip the clip's face track.

The detector's candidate list is upstream data: a row without a box, a
non-dict row, or a NaN score used to raise inside the per-clip guard (or,
for NaN, win max() and shadow every real detection), so the clip kept its
fallback centre crop even though a usable detection was in the same list.
"""
import math
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner

FRAME = {"width": 1920, "height": 1080}


def make_clip():
    return {
        "in_ms": 0, "out_ms": 2000, "aspect": "9:16",
        "face_track": None, "crop": runner._center_crop(FRAME, "9:16"),
    }


def attach(candidates):
    position = {"ms": 0.0}

    def seek(_prop, value):
        position["ms"] = value
        return True

    capture = types.SimpleNamespace(
        get=lambda prop: position["ms"] if prop == cv2.CAP_PROP_POS_MSEC else 30,
        set=seek, read=lambda: (True, object()), release=lambda: None,
    )
    cv2 = types.SimpleNamespace(
        VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_MSEC=0)
    main = types.SimpleNamespace(detect_face_candidates=lambda _image: candidates)
    clip = make_clip()
    with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
        runner._attach_face_tracks(Path("source.mp4"), [clip], FRAME)
    return clip


class FaceTrackCandidateIsolationTest(unittest.TestCase):
    def test_malformed_candidates_do_not_shadow_a_usable_detection(self):
        clip = attach([
            {"score": math.nan, "box": (0, 0, 10, 10)},
            "not-a-dict",
            {"score": 0.99},
            {"score": "high", "box": (0, 0, 10, 10)},
            {"score": 0.9, "box": (570, 340, math.inf, 400)},
            {"score": 0.8, "box": (570, 340, 300, 400)},
        ])
        self.assertIsNotNone(clip["face_track"])
        track = clip["face_track"][0]
        self.assertAlmostEqual(track["x"], 570 / 1920)
        self.assertAlmostEqual(track["width"], 300 / 1920)

    def test_missing_score_still_counts_as_zero(self):
        clip = attach([
            {"box": (100, 100, 200, 200)},
            {"score": 0.5, "box": (570, 340, 300, 400)},
        ])
        self.assertIsNotNone(clip["face_track"])
        self.assertAlmostEqual(clip["face_track"][0]["x"], 570 / 1920)

    def test_no_usable_candidate_keeps_the_fallback_crop(self):
        clip = attach([{"score": math.nan, "box": (0, 0, 10, 10)}, None])
        self.assertIsNone(clip["face_track"])
        self.assertEqual(clip["crop"], runner._center_crop(FRAME, "9:16"))

    def test_overflowing_integer_in_one_row_does_not_discard_the_other_rows(self):
        good = {"score": 120000, "box": [570, 340, 300, 400]}
        bad_rows = [{"score": 10**1000, "box": [0, 0, 10, 10]}]
        for coordinate in range(4):
            box = [0, 0, 10, 10]
            box[coordinate] = 10**1000
            bad_rows.append({"score": 1, "box": box})
        for index, bad in enumerate(bad_rows):
            for bad_first in [True, False]:
                with self.subTest(index=index, bad_first=bad_first):
                    clip = attach([bad, good] if bad_first else [good, bad])
                    self.assertIsNotNone(clip["face_track"])
                    self.assertAlmostEqual(clip["face_track"][0]["x"], 570 / 1920)

    def test_invisible_or_empty_box_does_not_shadow_a_visible_face(self):
        good = {"score": 120000, "box": [570, 340, 300, 400]}
        for box in [
            [1920, 0, 10, 10], [-20, 0, 10, 10],
            [0, 1080, 10, 10], [0, -20, 10, 10],
            [0, 0, 0, 10], [0, 0, 10, -1],
            [False, 0, 10, 10], [0, 0, math.nan, 10],
        ]:
            with self.subTest(box=box):
                clip = attach([{"score": 240000, "box": box}, good])
                self.assertIsNotNone(clip["face_track"])
                self.assertAlmostEqual(clip["face_track"][0]["x"], 570 / 1920)

    def test_pinned_detector_area_scores_and_partly_visible_boxes_remain_valid(self):
        # The pinned detector returns integer pixels and integer area scores,
        # and MediaPipe may put a face partly beyond an image edge.
        clip = attach([
            {"score": 10000, "box": [570, 340, 100, 100]},
            {"score": 120000, "box": [-100, -100, 300, 400]},
        ])
        self.assertIsNotNone(clip["face_track"])
        track = clip["face_track"][0]
        self.assertEqual(track["x"], 0)
        self.assertEqual(track["y"], 0)
        self.assertAlmostEqual(track["width"], 200 / 1920)
        self.assertAlmostEqual(track["height"], 300 / 1080)

    def test_missing_and_null_scores_remain_usable_zero_scores(self):
        for candidate in [{"box": [570, 340, 300, 400]}, {"score": None, "box": [570, 340, 300, 400]}]:
            with self.subTest(candidate=candidate):
                clip = attach([{"score": -1, "box": [0, 0, 10, 10]}, candidate])
                self.assertIsNotNone(clip["face_track"])
                self.assertAlmostEqual(clip["face_track"][0]["x"], 570 / 1920)


if __name__ == "__main__":
    unittest.main()
