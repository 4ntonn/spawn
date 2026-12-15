import unittest

from spawn_clipper.policy import windows_from_transcript


class TranscriptWindowSegmentTypesTest(unittest.TestCase):
    def test_malformed_segment_types_are_skipped_not_coerced(self):
        clips = windows_from_transcript(
            [
                {"start_ms": True, "end_ms": 20_000, "text": "bool start"},
                {"start_ms": "20000", "end_ms": "40000", "text": "string timing"},
                {"start_ms": 40_000.0, "end_ms": 60_000.0, "text": "float timing"},
                {"start_ms": 60_000, "end_ms": 80_000, "text": {"x": 1}},
                {"start_ms": 80_000, "end_ms": 100_000, "text": True},
                {"start_ms": 100_000, "end_ms": 108_000, "text": "valid speech"},
            ],
            120_000,
            4,
        )
        self.assertEqual(
            [(clip["in_ms"], clip["out_ms"]) for clip in clips],
            [(100_000, 108_000)],
        )
        self.assertEqual(clips[0]["captions"][0]["text"], "valid speech")


if __name__ == "__main__":
    unittest.main()
