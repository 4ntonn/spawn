import unittest

from spawn_clipper.policy import truncate_caption_text, windows_from_transcript


class CaptionBlankPrefixTest(unittest.TestCase):
    def test_visible_speech_behind_blank_prefix_is_retained(self):
        self.assertEqual(truncate_caption_text("\u200b" * 300 + "hello world"), "hello world")
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 20000, "text": "\u200b" * 300 + "hello world"}],
            60000,
            4,
        )
        self.assertEqual(clips[0]["captions"][0]["text"], "hello world")

    def test_plain_and_astral_text_unchanged(self):
        self.assertEqual(truncate_caption_text("hello world"), "hello world")
        self.assertEqual(len(truncate_caption_text("\U0001f600" * 200)), 120)


if __name__ == "__main__":
    unittest.main()
