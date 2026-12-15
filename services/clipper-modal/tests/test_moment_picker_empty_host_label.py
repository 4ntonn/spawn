import unittest

from spawn_clipper.policy import moment_picker


class MomentPickerEmptyHostLabelTest(unittest.TestCase):
    def test_empty_host_label_cannot_be_the_picker(self):
        for base in (
            "http://localhost../v1",
            "http://127.0.0.1../v1",
            "http://llm..example.com/v1",
            "http://.llm.example.com/v1",
        ):
            with self.subTest(base=base):
                self.assertEqual(
                    moment_picker({"LLM_BASE_URL": base}),
                    ("transcript_windows_no_llm", False),
                )

    def test_single_trailing_root_dot_still_works(self):
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://localhost.:8000/v1"}),
            ("local_llm", False),
        )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "https://llm.example.com./v1"}),
            ("local_llm", True),
        )


if __name__ == "__main__":
    unittest.main()
