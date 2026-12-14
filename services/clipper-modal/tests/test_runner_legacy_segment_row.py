import unittest

from spawn_clipper.runner import _transcript


class LegacyTranscriptSegmentRowTest(unittest.TestCase):
    def test_non_string_segment_text_is_skipped_not_stringified(self):
        for text in (123, True, ["hello"], {"text": "hello"}):
            with self.subTest(text=repr(text)):
                result = _transcript(
                    {
                        "language": "en",
                        "segments": [
                            {"start": 0, "end": 2, "text": text},
                            {"start": 2, "end": 4, "text": "honest speech"},
                        ],
                    },
                    30_000,
                )
                self.assertEqual(
                    [segment["text"] for segment in result["segments"]],
                    ["honest speech"],
                )

    def test_segment_without_start_or_end_is_skipped(self):
        result = _transcript(
            {
                "language": "en",
                "segments": [
                    {"end": 2, "text": "no start"},
                    {"start": 2, "text": "no end"},
                    {"start": 2, "end": 4, "text": "honest speech"},
                ],
            },
            30_000,
        )
        self.assertEqual(
            [(segment["start_ms"], segment["text"]) for segment in result["segments"]],
            [(2000, "honest speech")],
        )


if __name__ == "__main__":
    unittest.main()
