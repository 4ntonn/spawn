import socket
import unittest
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import PolicyError

LOOPBACK_V4 = "127.0.0.1"
LOOPBACK_V6 = "::1"


def _answers(*addresses):
    return [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", (address, 443, 0, 0))
        if ":" in address
        else (socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))
        for address in addresses
    ]


class PublicDnsGuardEmptyHostTest(unittest.TestCase):
    def test_none_or_empty_host_resolving_to_loopback_is_refused(self):
        for host in (None, "", b""):
            with self.subTest(host=host):
                with mock.patch("socket.getaddrinfo", return_value=_answers(LOOPBACK_V4, LOOPBACK_V6)):
                    with importer._public_dns_guard():
                        with self.assertRaises(PolicyError) as caught:
                            socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
                        self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")

    def test_empty_resolution_list_for_empty_host_is_refused(self):
        with mock.patch("socket.getaddrinfo", return_value=[]):
            with importer._public_dns_guard():
                with self.assertRaises(PolicyError) as caught:
                    socket.getaddrinfo(None, 443, type=socket.SOCK_STREAM)
                self.assertEqual(caught.exception.code, "IMPORT_FETCH_FAILED")


if __name__ == "__main__":
    unittest.main()
