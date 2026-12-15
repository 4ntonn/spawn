import unittest
from types import SimpleNamespace

from spawn_clipper.framing import _smooth_analysis


class FramingScenePartitionTest(unittest.TestCase):
    def run_analysis(self, boundaries, strategies):
        camera = SimpleNamespace(_spawn_faces=[], crop_width=100)
        analysis = _smooth_analysis(lambda *args: [None] * 10)
        return analysis("source", boundaries, strategies, 30, 640, 360, camera, None)

    def test_boundaries_must_partition_the_clip(self):
        for boundaries, strategies in (
            ([(0, 6), (4, 10)], ["TRACK", "TRACK"]),
            ([(0, 4), (6, 10)], ["TRACK", "TRACK"]),
            ([(-5, 10)], ["TRACK"]),
            ([(5, 10)], ["TRACK"]),
            ([(0, 5), (5, 5), (5, 10)], ["TRACK", "GENERAL", "TRACK"]),
            ([(0, 10)], ["TRACK", "GENERAL"]),
            ([], []),
        ):
            with self.subTest(boundaries=boundaries, strategies=strategies):
                with self.assertRaisesRegex(RuntimeError, "complete clip"):
                    self.run_analysis(boundaries, strategies)

    def test_contiguous_scenes_are_retained(self):
        self.assertEqual(
            self.run_analysis(
                [(0, 4), (4, 6), (6, 10)],
                ["TRACK", "GENERAL", "TRACK"],
            ),
            [None] * 10,
        )


if __name__ == "__main__":
    unittest.main()
