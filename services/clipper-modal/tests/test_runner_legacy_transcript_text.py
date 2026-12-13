"""The legacy (non-v2) transcript path must apply the same text rules as
the v2 evidence path and render admission: bidi/control characters and
lone surrogates in segment text, word text or the language label are
refused there, so retaining them here produces a suggestion whose
captions its own render request rejects (and a surrogate crashes the
suggestion document's UTF-8 encoding outright).
"""

import unittest

from spawn_clipper.runner import _transcript


class LegacyTranscriptTextTest(unittest.TestCase):
    def test_bidi_control_and_surrogate_segments_are_skipped(self):
        raw = {
            "language": "en",
            "segments": [
                {"start": 0, "end": 2, "text": "pay \u202eevil"},
                {"start": 2, "end": 4, "text": "pay \x00evil"},
                {"start": 4, "end": 6, "text": "pay \ud800evil"},
                {"start": 6, "end": 8, "text": "honest speech"},
            ],
        }
        result = _transcript(raw, 30_000)
        self.assertEqual([s["text"] for s in result["segments"]], ["honest speech"])

    def test_bidi_word_drops_the_word_list_not_the_segment(self):
        raw = {
            "language": "en",
            "segments": [
                {
                    "start": 0,
                    "end": 2,
                    "text": "honest speech",
                    "words": [
                        {"word": "honest", "start": 0, "end": 1},
                        {"word": "sp\u202eeech", "start": 1, "end": 2},
                    ],
                }
            ],
        }
        result = _transcript(raw, 30_000)
        self.assertEqual(len(result["segments"]), 1)
        self.assertNotIn("words", result["segments"][0])

    def test_bidi_or_surrogate_language_falls_back_to_unknown(self):
        for language in ("en\u202eevil", "en\ud800", "en\nx"):
            with self.subTest(language=language):
                result = _transcript({"language": language, "segments": []}, 30_000)
                self.assertEqual(result["language"], "unknown")

    def test_clean_transcript_is_unchanged(self):
        raw = {
            "language": "en",
            "segments": [
                {
                    "start": 0,
                    "end": 2,
                    "text": "honest speech",
                    "words": [
                        {"word": "honest", "start": 0, "end": 1},
                        {"word": "speech", "start": 1, "end": 2},
                    ],
                }
            ],
        }
        result = _transcript(raw, 30_000)
        self.assertEqual(result["language"], "en")
        self.assertEqual(
            [w["text"] for w in result["segments"][0]["words"]], ["honest", "speech"]
        )


if __name__ == "__main__":
    unittest.main()
