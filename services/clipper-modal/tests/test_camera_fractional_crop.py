import unittest

from spawn_clipper.camera_path import smooth_scene_camera


class CameraFractionalCropTest(unittest.TestCase):
    def test_smoothed_x_never_pushes_fractional_crop_past_the_frame(self):
        out = smooth_scene_camera([1000], [None], 30, 320.5, 1280)
        self.assertEqual(out, [959])
        self.assertLessEqual(out[0] + 320.5, 1280)

    def test_integer_crop_still_reaches_the_edge(self):
        self.assertEqual(smooth_scene_camera([1000], [None], 30, 320, 1280), [960])


if __name__ == "__main__":
    unittest.main()
