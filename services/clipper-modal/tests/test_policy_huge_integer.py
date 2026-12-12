import unittest

from spawn_clipper.policy import (
    PolicyError,
    parse_import_request,
    parse_job_request,
    parse_render_request,
)


class HugeJsonIntegerTest(unittest.TestCase):
    def test_overlong_integer_is_request_invalid_not_value_error(self):
        # json.loads raises a plain ValueError (not JSONDecodeError) when an
        # integer literal exceeds Python's int-string conversion limit; the
        # API layer only maps PolicyError to 422, so this used to be a 500.
        body = b'{"job_id":' + b"9" * 5000 + b"}"
        for parse in (parse_job_request, parse_render_request, parse_import_request):
            with self.subTest(parse=parse.__name__):
                with self.assertRaises(PolicyError) as caught:
                    parse(body)
                self.assertEqual(caught.exception.code, "REQUEST_INVALID")


if __name__ == "__main__":
    unittest.main()
