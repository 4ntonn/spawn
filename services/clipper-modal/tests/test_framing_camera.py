"""Regression tests for _face_safe_camera input validation and bounds clamping."""
import math
import unittest

from spawn_clipper.framing import _face_safe_camera
from spawn_clipper.framing import _smooth_analysis
from unittest.mock import patch


class _StubCamera:
    """Strict fixture modeling SmoothedCameraman unpacking and scene-snap state."""

    def __init__(self, crop_width=600, video_width=1920, center_x=960):
        self.crop_width = crop_width
        self.video_width = video_width
        self.current_center_x = center_x
        self.target_center_x = center_x
        self._pending_snap = False
        self.forwarded_boxes = []

    def begin_scene(self):
        self._pending_snap = True

    def update_target(self, box):
        self.forwarded_boxes.append(box)
        if box is None:
            return
        x, _y, w, _h = box
        center = x + w / 2
        self.target_center_x = center
        if self._pending_snap:
            self.current_center_x = center
            self._pending_snap = False

    def get_crop_box(self, force_snap=False):
        if force_snap:
            self.current_center_x = self.target_center_x
        x1 = int(max(0, self.current_center_x - self.crop_width / 2))
        return x1, 0, x1 + self.crop_width, 1080


class FaceSafeCameraTests(unittest.TestCase):
    def test_completed_detection_misses_clear_evidence_but_skipped_frames_hold(self):
        class Tracker:
            def get_target(self, frame):
                return (1200,100,200,200) if frame in (0,12) else None
        for fallback in (False, True):
            camera = _face_safe_camera(_StubCamera)()
            tracker = Tracker()
            original = tracker.get_target
            def analyze(_source, _bounds, _strategies, _fps, _width, _height, camera, tracker):
                xs = []
                for frame in range(16):
                    if frame % 4 == 0:
                        target = tracker.get_target(frame)
                        if target:
                            camera.update_target(target)
                        elif fallback and frame == 8:
                            camera.update_target((1000,100,200,200))
                    xs.append(camera.get_crop_box()[0])
                return xs
            with patch("spawn_clipper.framing.smooth_scene_camera", side_effect=lambda xs, *_args: xs):
                _smooth_analysis(analyze)("source",[(0,16)],["TRACK"],30,1920,1080,camera,tracker)
            self.assertEqual(camera._spawn_faces[:4],[(1200.0,100.0,200.0,200.0)]*4)
            self.assertEqual(camera._spawn_faces[4:8],[None]*4)
            self.assertEqual(camera._spawn_faces[8:12],[(1000.0,100.0,200.0,200.0)]*4 if fallback else [None]*4)
            self.assertEqual(camera._spawn_faces[12:],[(1200.0,100.0,200.0,200.0)]*4)
            self.assertEqual(tracker.get_target,original)
            self.assertNotIn("get_target",tracker.__dict__)

    def test_detection_observer_is_restored_after_failed_analysis(self):
        class Tracker:
            def get_target(self): return None
        tracker = Tracker()
        camera = _face_safe_camera(_StubCamera)()
        def fail(*_args): raise RuntimeError("decode failed")
        with self.assertRaisesRegex(RuntimeError,"decode failed"):
            _smooth_analysis(fail)("source",[(0,1)],["TRACK"],30,1920,1080,camera,tracker)
        self.assertNotIn("get_target",tracker.__dict__)

    def test_clamps_x1_non_negative_when_video_narrower_than_crop(self):
        camera = _face_safe_camera(_StubCamera)(crop_width=600, video_width=500, center_x=250)
        camera.update_target((150, 100, 200, 200))
        x1, _y1, x2, _y2 = camera.get_crop_box()
        self.assertGreaterEqual(x1, 0)
        self.assertEqual(x2, x1 + 600)

    def test_ignores_non_positive_width_or_height_face_boxes(self):
        for bad_box in ((700, 100, -100, 200), (700, 100, 0, 200), (700, 100, 200, 0), (700, 100, 200, -50)):
            camera = _face_safe_camera(_StubCamera)()
            camera.update_target(bad_box)
            self.assertEqual(camera.forwarded_boxes, [None])
            self.assertEqual(camera.current_center_x, 960)
            self.assertEqual(camera.target_center_x, 960)
            self.assertIsNone(camera._safe_face, f"accepted invalid box {bad_box}")
            camera.get_crop_box()
            self.assertEqual(camera._spawn_faces, [None])

    def test_ignores_non_finite_bool_overflow_and_short_face_boxes(self):
        for bad_box in (
            (700, math.nan, 200, 200),
            (700, 100, 200, math.inf),
            (700, 100, True, 200),
            (700, 100, 200),
            (10**400, 100, 200, 200),
        ):
            camera = _face_safe_camera(_StubCamera)()
            camera.update_target(bad_box)
            self.assertEqual(camera.forwarded_boxes, [None])
            self.assertIsNone(camera._safe_face, f"accepted invalid box {bad_box}")

    def test_invalid_detection_after_begin_scene_preserves_pending_snap_for_first_valid_box(self):
        camera = _face_safe_camera(_StubCamera)(crop_width=600, video_width=1920, center_x=960)
        camera.begin_scene()

        camera.update_target((100, 100, 200, 0))
        self.assertEqual(camera.current_center_x, 960)
        self.assertEqual(camera.target_center_x, 960)
        self.assertTrue(camera._pending_snap)
        self.assertIsNone(camera._safe_face)

        camera.update_target((700, 100, 200))
        self.assertEqual(camera.current_center_x, 960)
        self.assertEqual(camera.target_center_x, 960)
        self.assertTrue(camera._pending_snap)
        self.assertIsNone(camera._safe_face)

        camera.update_target((1200, 100, 200, 200))
        self.assertEqual(camera.current_center_x, 1300)
        self.assertEqual(camera.target_center_x, 1300)
        self.assertFalse(camera._pending_snap)
        self.assertEqual(camera._safe_face, (1200.0, 100.0, 200.0, 200.0))
        self.assertEqual(camera.forwarded_boxes, [None, None, (1200.0, 100.0, 200.0, 200.0)])

    def test_missing_detection_clears_stale_safe_face(self):
        camera = _face_safe_camera(_StubCamera)()
        camera.begin_scene()
        camera.update_target((1200, 100, 200, 200))
        camera.get_crop_box()
        self.assertEqual(camera._spawn_faces, [(1200.0, 100.0, 200.0, 200.0)])

        # The face is lost: this frame has no detection, so the old box
        # must not be recorded as its evidence or constrain its crop.
        camera.update_target(None)
        self.assertIsNone(camera._safe_face)
        camera.get_crop_box()
        self.assertEqual(camera._spawn_faces[-1], None)

        # An invalid detection is likewise missing data, not the old face.
        camera.update_target((1200, 100, 200, 200))
        self.assertEqual(camera._safe_face, (1200.0, 100.0, 200.0, 200.0))
        camera.update_target((1200, 100, 0, 200))
        self.assertIsNone(camera._safe_face)
        camera.get_crop_box()
        self.assertEqual(camera._spawn_faces[-1], None)

    def test_face_bound_is_not_truncated_below_the_padded_face_edge(self):
        # Face 430.9..630.9, pad 70: keeping the padded face inside a
        # 600px crop needs x1 >= 100.9. Truncating the clamped bound gave
        # x1=100, clipping the padded edge the clamp had just satisfied.
        camera = _face_safe_camera(_StubCamera)(crop_width=600, video_width=1920, center_x=300)
        camera.update_target((430.9, 100, 200, 200))
        x1, _y1, x2, _y2 = camera.get_crop_box()
        self.assertEqual(x1, 101)
        self.assertEqual(x2, x1 + 600)


if __name__ == "__main__":
    unittest.main()
