"""The legacy transcript language label is a string label or "unknown", never a repr."""
import unittest

from spawn_clipper.runner import _transcript


class LegacyLanguageLabelTest(unittest.TestCase):
    def test_non_string_language_falls_back_to_unknown(self):
        for language in (123, True, ["en"], {"code": "en"}):
            with self.subTest(language=language):
                result = _transcript({"language": language, "segments": []}, 30_000)
                self.assertEqual(result["language"], "unknown")

    def test_language_label_is_capped_at_32_utf16_units(self):
        # 17 astral characters are 34 UTF-16 units; the v2 guard caps the
        # label at 32 units, so 16 characters are retained, not 17.
        result = _transcript({"language": "\U0001f600" * 17, "segments": []}, 30_000)
        self.assertEqual(result["language"], "\U0001f600" * 16)

    def test_clean_language_is_unchanged(self):
        result = _transcript({"language": " en ", "segments": []}, 30_000)
        self.assertEqual(result["language"], "en")


if __name__ == "__main__":
    unittest.main()
