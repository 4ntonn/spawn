import unittest
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import PolicyError


class ImportFormatDnsDedupeTest(unittest.TestCase):
    def test_each_distinct_media_host_resolves_once_per_format(self):
        # A fragmented rendition names one host in its URL, manifest, base
        # and every fragment. Resolving per URL made a 500-fragment format
        # issue 501 getaddrinfo calls for one host before downloading.
        resolved: list[str] = []
        chosen = {
            "url": "https://cdn.example.com/v.mp4",
            "manifest_url": "https://cdn.example.com/manifest.m3u8",
            "fragment_base_url": "https://cdn.example.com/segments/",
            "fragments": [
                {"url": f"https://cdn.example.com/seg{i}.ts"} for i in range(500)
            ] + [{"path": "seg-final.ts"}, {"url": "https://media.example.com/seg.ts"}],
        }
        with mock.patch.object(
            importer,
            "resolve_public",
            side_effect=lambda host: (resolved.append(host), ["93.184.216.34"])[1],
        ):
            importer._validate_platform_format_urls(chosen)
        self.assertEqual(resolved, ["cdn.example.com", "media.example.com"])

    def test_a_private_host_still_refuses_and_is_not_cached_as_checked(self):
        chosen = {
            "url": "https://cdn.example.com/v.mp4",
            "fragments": [{"url": "https://media.example.com/seg.ts"}],
        }
        calls: list[str] = []

        def refuse_media(host):
            calls.append(host)
            if host == "media.example.com":
                raise PolicyError("IMPORT_URL_PRIVATE")
            return ["93.184.216.34"]

        seen: set[str] = set()
        with mock.patch.object(importer, "resolve_public", side_effect=refuse_media):
            with self.assertRaises(PolicyError):
                importer._validate_platform_format_urls(chosen, seen)
            # The refused host was not marked resolved, so a retry re-checks
            # it instead of treating the earlier refusal as a pass.
            with self.assertRaises(PolicyError):
                importer._validate_platform_format_urls(chosen, seen)
        self.assertEqual(calls, ["cdn.example.com", "media.example.com", "media.example.com"])


if __name__ == "__main__":
    unittest.main()
