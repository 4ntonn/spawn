import unittest
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import PolicyError


class PlatformFragmentEmptyTest(unittest.TestCase):
    def test_fragment_without_url_or_path_is_refused(self):
        chosen_list = [
            {"url": "https://cdn.example.com/v.mp4", "fragments": [{}]},
            {
                "url": "https://cdn.example.com/v.mp4",
                "fragment_base_url": "https://cdn.example.com/base/",
                "fragments": [{"path": ""}],
            },
            {
                "url": "https://cdn.example.com/v.mp4",
                "fragments": [{"url": None, "path": None}],
            },
        ]
        with mock.patch.object(
            importer, "resolve_public", return_value=["93.184.216.34"]
        ):
            for chosen in chosen_list:
                with self.subTest(chosen=chosen):
                    with self.assertRaises(PolicyError):
                        importer._validate_platform_format_urls(chosen)

    def test_fragment_with_path_still_works(self):
        chosen = {
            "url": "https://cdn.example.com/v.mp4",
            "fragment_base_url": "https://cdn.example.com/base/",
            "fragments": [{"path": "seg1.ts"}],
        }
        with mock.patch.object(
            importer, "resolve_public", return_value=["93.184.216.34"]
        ):
            importer._validate_platform_format_urls(chosen)


if __name__ == "__main__":
    unittest.main()
