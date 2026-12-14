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

    def test_v2_language_guard_spellings_fall_back_to_unknown(self):
        # The v2 language guard (transcript.py) also refuses the
        # line/paragraph separators, the blank fillers, the combining
        # grapheme joiner, and every Cf character except ZWNJ/ZWJ:
        # embedded, they make distinct labels render as the same label.
        for language in (
            "en\u2028x",
            "en\u2029x",
            "e\u200bn",
            "en\ufeff",
            "e\u2800n",
            "e\u115fn",
            "e\u1160n",
            "e\u17b4n",
            "e\u17b5n",
            "e\u3164n",
            "e\uffa0n",
            "e\u034fn",
        ):
            with self.subTest(language=language):
                result = _transcript({"language": language, "segments": []}, 30_000)
                self.assertEqual(result["language"], "unknown")

    def test_zwnj_zwj_language_label_is_retained(self):
        # ZWNJ/ZWJ stay allowed, exactly as in the v2 guard: real
        # scripts need them inside a visible label.
        for language in ("fa\u200c", "fa\u200d"):
            with self.subTest(language=language):
                result = _transcript({"language": language, "segments": []}, 30_000)
                self.assertEqual(result["language"], language)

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
