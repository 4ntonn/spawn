import unittest

from spawn_clipper.policy import moment_picker


class MomentPickerBlankGeminiKeyTest(unittest.TestCase):
    def test_whitespace_only_key_is_no_key(self):
        self.assertEqual(
            moment_picker({"GEMINI_API_KEY": " \t"}),
            ("transcript_windows_no_llm", False),
        )
        self.assertEqual(
            moment_picker(
                {"GEMINI_API_KEY": " ", "LLM_BASE_URL": "http://localhost:8000/v1"}
            ),
            ("local_llm", False),
        )

    def test_real_key_still_picks_gemini(self):
        self.assertEqual(moment_picker({"GEMINI_API_KEY": "abc"}), ("gemini", True))


if __name__ == "__main__":
    unittest.main()
