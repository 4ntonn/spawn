"""The pinned connection uses the resolver's preferred address, not a sorted one."""
import socket
import unittest
from unittest import mock

from spawn_clipper.importer import pinned_target, resolve_public
from spawn_clipper.policy import PolicyError

IPV4 = "93.184.215.14"
IPV6 = "2606:2800:21f:cb07:6820:80da:af6b:8b2c"


def answers(*addresses):
    # getaddrinfo order is the RFC 6724 destination preference of this host.
    return [
        (socket.AF_INET6, socket.SOCK_STREAM, 6, "", (address, 443, 0, 0))
        if ":" in address
        else (socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, 443))
        for address in addresses
    ]


class ResolverOrderTest(unittest.TestCase):
    def test_connects_to_the_first_address_the_resolver_prefers(self):
        cases = (
            ((IPV4, IPV6), f"https://{IPV4}/v.mp4?sig=a"),
            ((IPV6, IPV4), f"https://[{IPV6}]/v.mp4?sig=a"),
        )
        for order, expected in cases:
            with self.subTest(order=order), mock.patch("socket.getaddrinfo", return_value=answers(*order)):
                self.assertEqual(pinned_target("https://media.example.com/v.mp4?sig=a"), (expected, "media.example.com"))

    def test_keeps_order_and_drops_repeated_answers(self):
        repeated = answers(IPV4, IPV6, IPV4, IPV6)
        with mock.patch("socket.getaddrinfo", return_value=repeated):
            self.assertEqual(resolve_public("media.example.com"), [IPV4, IPV6])

    def test_every_answer_is_still_checked(self):
        for order in ((IPV4, "10.0.0.5"), ("10.0.0.5", IPV4), (IPV6, "::1")):
            with self.subTest(order=order), mock.patch("socket.getaddrinfo", return_value=answers(*order)):
                with self.assertRaises(PolicyError) as caught:
                    pinned_target("https://media.example.com/v.mp4")
                self.assertEqual(caught.exception.code, "IMPORT_URL_PRIVATE")


if __name__ == "__main__":
    unittest.main()
