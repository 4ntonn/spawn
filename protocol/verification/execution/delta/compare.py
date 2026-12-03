"""Compare the guest kernel, compiled for the host CPU, with the pinned Python verifier."""
import contextlib
import itertools
import os
from pathlib import Path
import random
import subprocess
import tempfile

from baseline import accepts

HERE = Path(__file__).resolve().parent


def encode(signatures):
    result = bytearray([len(signatures)])
    for roots, missed in signatures:
        result.extend([len(roots), *roots, len(missed), *missed])
    return bytes(result)


def cases():
    roots = list(itertools.combinations(range(7), 3))
    missed = list(itertools.combinations(range(9), 3))
    rand = random.Random(481)
    quad = [((0, 1, 2 + i), e) for i, e in enumerate(itertools.combinations(range(4), 3))]
    yield encode(quad)
    # Enumerate single-coordinate perturbations around a four-signature certificate
    # with four balanced triples and a shared pair with two balanced witnesses.
    encoded = encode(quad)
    for pos in range(len(encoded)):
        for value in range(10):
            yield encoded[:pos] + bytes([value]) + encoded[pos + 1:]
    for name in ('pass', 'reject'):
        yield (HERE / 'fixtures' / f'{name}.bin').read_bytes()
    for n in range(14):
        for _ in range(64):
            yield encode([(rand.choice(roots), rand.choice(missed)) for _ in range(n)])
    for data in [b'', b'\x01', b'\x0e' + bytes(8 * 14), encode(quad) + b'\x00']:
        yield data


def main():
    with tempfile.TemporaryDirectory() as directory:
        source = Path(directory, 'main.rs')
        source.write_text('''
            #[path = KERNEL_PATH] mod kernel;
            use std::io::{self, BufRead};
            fn main() {
                for text in io::stdin().lock().lines().map_while(Result::ok) {
                    let bytes = text.as_bytes().chunks_exact(2).map(|chunk| {
                        u8::from_str_radix(std::str::from_utf8(chunk).unwrap(), 16).unwrap()
                    }).collect::<Vec<u8>>();
                    println!("{}", u8::from(bytes.len() <= kernel::MAX_INPUT && kernel::accepts(&bytes)));
                }
            }
        '''.replace('KERNEL_PATH', '"' + (HERE / 'kernel.rs').as_posix() + '"'))
        binary = Path(directory, 'compare')
        subprocess.run(['rustc', '--edition=2021', '-O', source, '-o', binary], check=True)
        inputs = list(cases())
        with open(os.devnull, 'w') as quiet, contextlib.redirect_stdout(quiet):
            expected = [int(accepts(data)) for data in inputs]
        native = subprocess.run([binary], input=''.join(data.hex() + '\n' for data in inputs),
                                text=True, capture_output=True, check=True)
        actual = [int(line) for line in native.stdout.splitlines()]
        if len(actual) != len(expected):
            raise AssertionError('unexpected number of results')
        for data, a, e in zip(inputs, actual, expected):
            if a != e:
                raise AssertionError(f'{data.hex()}: guest kernel {a}, Python {e}')
        print(f'{len(inputs)} comparisons: {sum(expected)} pass, {len(inputs) - sum(expected)} reject')


if __name__ == '__main__':
    main()
