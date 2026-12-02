"""A deeply nested request body is a typed REQUEST_INVALID, never a raw RecursionError."""

import unittest

from spawn_clipper.policy import (
    MAX_REQUEST_BYTES,
    PolicyError,
    parse_import_request,
    parse_job_request,
    parse_render_request,
)

# Both bodies are about 60000 bytes, inside MAX_REQUEST_BYTES, and nest
# deeper than the json decoder's recursion limit (Python 3.11 to 3.13).
DEPTH = 30_000
NESTED_ARRAY = b"[" * DEPTH + b"]" * DEPTH
NESTED_OBJECT = b'{"a":' * 10_000 + b"0" + b"}" * 10_000


class DeeplyNestedRequestTests(unittest.TestCase):
    def test_bodies_fit_the_request_cap(self):
        self.assertLessEqual(len(NESTED_ARRAY), MAX_REQUEST_BYTES)
        self.assertLessEqual(len(NESTED_OBJECT), MAX_REQUEST_BYTES)

    def test_every_parser_rejects_deep_nesting_with_request_invalid(self):
        for parse in (parse_job_request, parse_render_request, parse_import_request):
            for body in (NESTED_ARRAY, NESTED_OBJECT):
                with self.subTest(parser=parse.__name__, body=body[:5]):
                    with self.assertRaises(PolicyError) as caught:
                        parse(body)
                    self.assertEqual(caught.exception.code, "REQUEST_INVALID")

    def test_shallow_malformed_json_is_unchanged(self):
        for parse in (parse_job_request, parse_render_request, parse_import_request):
            with self.subTest(parser=parse.__name__):
                with self.assertRaises(PolicyError) as caught:
                    parse(b"[[[")
                self.assertEqual(caught.exception.code, "REQUEST_INVALID")


if __name__ == "__main__":
    unittest.main()
