"""Caption-word text cap counts UTF-16 units, like the edit-manifest path."""
import unittest

from spawn_clipper.policy import PolicyError, validate_caption_words
from spawn_clipper.runner import _transcript_words

ASTRAL = "\U0001F600"


class CaptionWordTextUnitsTest(unittest.TestCase):
    def test_legacy_admission_rejects_word_over_unit_cap(self):
        with self.assertRaises(PolicyError):
            validate_caption_words([{"from_ms": 0, "to_ms": 100, "text": ASTRAL * 33}], 1000)
        validate_caption_words([{"from_ms": 0, "to_ms": 100, "text": ASTRAL * 32}], 1000)

    def test_transcript_words_drop_word_over_unit_cap(self):
        raw = [{"word": ASTRAL * 33, "start": 0, "end": 0.5}]
        self.assertEqual(_transcript_words(raw, 0, 1000), [])
        raw = [{"word": ASTRAL * 32, "start": 0, "end": 0.5}]
        self.assertEqual(len(_transcript_words(raw, 0, 1000)), 1)


if __name__ == "__main__":
    unittest.main()
