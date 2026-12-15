"""An imported H.264 source is remuxed only when it is already 8-bit 4:2:0.

A 10-bit (High 10) or 4:2:2/4:4:4 (High 4:2:2, High 4:4:4 Predictive) H.264
file is still codec "h264", but browsers and phones do not decode it. It must
take the libx264 re-encode path, which pins yuv420p, like every render encode.
"""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _fit


def h264_source(path: Path, pix_fmt: str) -> None:
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", pix_fmt,
        "-c:a", "aac", "-shortest", "-f", "mp4", str(path),
    ], check=True, capture_output=True)


def video_stream(path: Path) -> dict:
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", str(path)]))["streams"][0]


class ImportFitPixelFormatTest(unittest.TestCase):
    def test_10_bit_and_422_444_h264_imports_are_reencoded_to_8_bit_420(self):
        for pix_fmt in ("yuv420p10le", "yuv422p", "yuv444p"):
            with self.subTest(pix_fmt=pix_fmt), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source = root / "download.mp4"
                h264_source(source, pix_fmt)
                self.assertEqual(video_stream(source)["pix_fmt"], pix_fmt)
                output = _fit(source, root, 8 * 1024 * 1024, 60_000)
                self.assertEqual(output.name, "encoded.mp4")
                stream = video_stream(output)
                self.assertEqual(stream["codec_name"], "h264")
                self.assertEqual(stream["pix_fmt"], "yuv420p")

    def test_lossless_420_h264_import_is_reencoded_not_remuxed(self):
        # A lossless (-qp 0) encode keeps pix_fmt yuv420p but switches the
        # profile to High 4:4:4 Predictive, which browsers and phones do
        # not decode either. The pix_fmt check alone remuxes it as is.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                "-i", "testsrc=size=320x240:rate=10:duration=2",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                "-c:v", "libx264", "-preset", "ultrafast", "-qp", "0",
                "-pix_fmt", "yuv420p",
                "-c:a", "aac", "-shortest", "-f", "mp4", str(source),
            ], check=True, capture_output=True)
            stream = video_stream(source)
            self.assertEqual(stream["pix_fmt"], "yuv420p")
            self.assertEqual(stream["profile"], "High 4:4:4 Predictive")
            output = _fit(source, root, 8 * 1024 * 1024, 60_000)
            self.assertEqual(output.name, "encoded.mp4")
            stream = video_stream(output)
            self.assertEqual(stream["codec_name"], "h264")
            self.assertEqual(stream["pix_fmt"], "yuv420p")
            self.assertIn(stream["profile"], ("Main", "High", "Baseline", "Constrained Baseline"))

    def test_8_bit_420_h264_import_is_still_remuxed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download.mp4"
            h264_source(source, "yuv420p")
            output = _fit(source, root, 8 * 1024 * 1024, 60_000)
            self.assertEqual(output.name, "copy.mp4")
            self.assertEqual(video_stream(output)["pix_fmt"], "yuv420p")


if __name__ == "__main__":
    unittest.main()
