"""A source with an odd pixel height is re-encoded to an even height, not refused."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _fit


def odd_source(path: Path, width: int, height: int) -> None:
    # MPEG-4 Part 2 is not h264, so _fit must take the libx264 re-encode path.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=size={width}x{height}:rate=10:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "mpeg4", "-c:a", "aac", "-shortest", str(path),
    ], check=True, capture_output=True)


def video_stream(path: Path) -> dict:
    return json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", str(path)]))["streams"][0]


class ImportFitEvenHeightTest(unittest.TestCase):
    def test_odd_height_source_is_reencoded_to_an_even_frame(self):
        for width, height in ((320, 241), (321, 241), (640, 359)):
            with self.subTest(size=f"{width}x{height}"), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source = root / "download.mp4"
                odd_source(source, width, height)
                output = _fit(source, root, 8 * 1024 * 1024, 60_000)
                self.assertEqual(output.name, "encoded.mp4")
                stream = video_stream(output)
                self.assertEqual(stream["codec_name"], "h264")
                self.assertEqual(stream["height"] % 2, 0)
                self.assertEqual(stream["width"] % 2, 0)
                self.assertEqual(stream["height"], height - 1)

    def test_one_pixel_short_side_is_reencoded_to_an_even_frame(self):
        # trunc(1/2)*2 is 0, which scale reads as "keep the one-pixel side";
        # libx264 with yuv420p then rejects the odd frame outright.
        for (width, height), expected in (((1, 16), (2, 32)), ((16, 1), (32, 2))):
            with self.subTest(size=f"{width}x{height}"), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                source = root / "download.mp4"
                odd_source(source, width, height)
                output = _fit(source, root, 8 * 1024 * 1024, 60_000)
                self.assertEqual(output.name, "encoded.mp4")
                stream = video_stream(output)
                self.assertEqual((stream["width"], stream["height"]), expected)


if __name__ == "__main__":
    unittest.main()
