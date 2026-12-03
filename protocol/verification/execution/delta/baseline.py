"""Run the pinned ProximityPrize W6 verify function against the binary certificate."""
import argparse
import contextlib
import os
import sys

from upstream.verify_function import verify

MAX_SIGNATURES = 13
MAX_INPUT = 1 + 8 * MAX_SIGNATURES


def accepts(data):
    if not data or not 1 <= data[0] <= MAX_SIGNATURES or len(data) != 1 + 8 * data[0]:
        return False
    signatures = []
    for pos in range(1, len(data), 8):
        if data[pos] != 3 or data[pos + 4] != 3:
            return False
        signatures.append((data[pos + 1:pos + 4], data[pos + 5:pos + 8]))
    try:
        verify(signatures)
        return True
    except AssertionError:
        return False


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('input')
    args = parser.parse_args()
    if args.input == '-':
        data = sys.stdin.buffer.read(MAX_INPUT + 1)
    else:
        with open(args.input, 'rb') as source:
            data = source.read(MAX_INPUT + 1)
    with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet):
        result = int(accepts(data))
    print(result)
