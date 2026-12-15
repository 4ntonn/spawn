import unittest

from spawn_clipper.policy import moment_picker


class MomentPickerPercentHostTest(unittest.TestCase):
    def test_percent_encoded_host_cannot_be_the_picker(self):
        for base in (
            "http://local%68ost:8000/v1",
            "http://llm%2eexample.com/v1",
            "https://%6clm.example.com/v1",
        ):
            with self.subTest(base=base):
                self.assertEqual(
                    moment_picker({"LLM_BASE_URL": base}),
                    ("transcript_windows_no_llm", False),
                )

    def test_plain_hosts_still_work(self):
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://localhost:8000/v1"}),
            ("local_llm", False),
        )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "https://llm.example.com/v1"}),
            ("local_llm", True),
        )


if __name__ == "__main__":
    unittest.main()
