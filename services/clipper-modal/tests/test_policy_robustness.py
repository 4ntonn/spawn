"""Regression: a malformed LLM_BASE_URL must not abort moment picking."""
import unittest

from spawn_clipper.policy import moment_picker


class MalformedLlmBaseUrlTest(unittest.TestCase):
    def test_malformed_llm_base_url_does_not_abort_moment_picking(self):
        # urlparse raises ValueError for an unclosed IPv6 literal. An operator
        # typo in LLM_BASE_URL must fall back, not abort clip planning.
        picker, leaves = moment_picker({"LLM_BASE_URL": "http://[::1"})
        self.assertEqual(picker, "local_llm")
        self.assertFalse(leaves)


if __name__ == "__main__":
    unittest.main()
