"""Regression tests for _face_safe_camera input validation and bounds clamping."""
import math
import unittest

from spawn_clipper.framing import _face_safe_camera


class _StubCamera:
    def __init__(self, crop_width=600, video_width=1920, center_x=700):
        self.crop_width = crop_width
        self.video_width = video_width
        self.current_center_x = center_x
        self.target_center_x = center_x

    def begin_scene(self):
        pass

    def update_target(self, box):
        if box and len(box) >= 3:
            self.target_center_x = box[0] + box[2] / 2

    def get_crop_box(self, force_snap=False):
        x1 = int(max(0, self.current_center_x - self.crop_width / 2))
        return x1, 0, x1 + self.crop_width, 1080


class FaceSafeCameraTests(unittest.TestCase):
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
            self.assertIsNone(camera._safe_face, f"accepted invalid box {bad_box}")
            camera.get_crop_box()
            self.assertEqual(camera._spawn_faces, [None])

    def test_ignores_non_finite_and_bool_face_box_components(self):
        for bad_box in (
            (700, math.nan, 200, 200),
            (700, 100, 200, math.inf),
            (700, 100, True, 200),
            (700, 100, 200),
        ):
            camera = _face_safe_camera(_StubCamera)()
            camera.update_target(bad_box)
            self.assertIsNone(camera._safe_face, f"accepted invalid box {bad_box}")


if __name__ == "__main__":
    unittest.main()
