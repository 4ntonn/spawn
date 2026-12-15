import unittest

from spawn_clipper.runner import _transcript


class LegacyLanguageUnitsTest(unittest.TestCase):
    def test_astral_language_is_capped_in_utf16_units(self):
        result = _transcript({"language": "\U0001f600" * 20, "segments": []}, 60000)
        self.assertEqual(len(result["language"].encode("utf-16-le")) // 2, 32)
        self.assertEqual(result["language"], "\U0001f600" * 16)

    def test_plain_language_still_works(self):
        result = _transcript({"language": "en", "segments": []}, 60000)
        self.assertEqual(result["language"], "en")


if __name__ == "__main__":
    unittest.main()
