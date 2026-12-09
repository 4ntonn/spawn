import unittest

from spawn_clipper.runner import _ass, _ass_literal


class CaptionControlCharsTest(unittest.TestCase):
    def test_non_whitespace_controls_are_stripped_from_ass_text(self):
        self.assertEqual(_ass_literal("Hello\x00 world\x07\x7f"), "Hello world")
        output = _ass(
            [{"from_ms": 0, "to_ms": 1000, "text": "Hello\x00 world\x07"}],
            duration_ms=1000,
        )
        self.assertNotIn("\x00", output)
        self.assertNotIn("\x07", output)
        self.assertIn("Hello world", output)

    def test_joiner_and_emoji_are_preserved(self):
        self.assertEqual(_ass_literal("a\u200db"), "a\u200db")


if __name__ == "__main__":
    unittest.main()
