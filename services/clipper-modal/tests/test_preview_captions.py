"""Regression: preview caption samples are s16le on every host byte order."""
import importlib.util
import unittest
from pathlib import Path


def _load_preview():
    path = Path(__file__).resolve().parents[1] / "scripts" / "preview_captions.py"
    spec = importlib.util.spec_from_file_location("preview_captions", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class S16leSampleTest(unittest.TestCase):
    def test_decode_and_encode_use_little_endian(self):
        preview = _load_preview()
        # 0x0102, -2 and 0x7fff as ffmpeg's s16le stream and WAV PCM store them.
        raw = bytes([0x02, 0x01, 0xFE, 0xFF, 0xFF, 0x7F])
        samples = preview._decode_s16le(raw)
        self.assertEqual(list(samples), [0x0102, -2, 0x7FFF])
        self.assertEqual(preview._encode_s16le(samples), raw)


if __name__ == "__main__":
    unittest.main()
