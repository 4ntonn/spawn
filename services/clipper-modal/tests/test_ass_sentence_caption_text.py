import unittest

from spawn_clipper import runner


class AssSentenceCaptionTextTest(unittest.TestCase):
    def test_malformed_sentence_text_is_not_burned_in(self):
        ass = runner._ass(
            [
                {"text": {"x": 1}, "from_ms": 0, "to_ms": 1000},
                {"text": "safe\u202eevil", "from_ms": 1000, "to_ms": 2000},
                {"text": "\u200b\u2060", "from_ms": 2000, "to_ms": 3000},
                {"text": "valid line", "from_ms": 3000, "to_ms": 4000},
            ],
            duration_ms=5000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("valid line", dialogues[0])

    def test_sentence_text_truncates_by_utf16_units(self):
        ass = runner._ass(
            [{"text": "\U0001f600" * 121, "from_ms": 0, "to_ms": 1000}],
            duration_ms=5000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertEqual(dialogues[0].count("\U0001f600"), 120)


if __name__ == "__main__":
    unittest.main()
