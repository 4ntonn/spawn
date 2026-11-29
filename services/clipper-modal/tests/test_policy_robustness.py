"""Regression: one malformed transcript entry must not abort clip planning."""
import unittest

from spawn_clipper.policy import windows_from_transcript


class MalformedTranscriptSegmentTest(unittest.TestCase):
    def test_non_dict_transcript_segments_are_ignored(self):
        # A transcript can carry a null/string entry among valid segments.
        # One malformed entry must be skipped, not abort clip planning.
        segments = [
            {"start_ms": 0, "end_ms": 8_000, "text": "Hello world"},
            None,
            "oops",
            [],
        ]
        clips = windows_from_transcript(segments, 60_000, 3)
        self.assertEqual([(c["in_ms"], c["out_ms"]) for c in clips], [(0, 8_000)])


if __name__ == "__main__":
    unittest.main()
