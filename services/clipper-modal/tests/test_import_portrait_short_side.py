"""A re-encoded import keeps its tier on the short side, so a portrait recording is not shrunk."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _fit


def source(path: Path, width: int, height: int) -> None:
    # MPEG-4 Part 2 is not h264, so _fit must take the libx264 re-encode path.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=size={width}x{height}:rate=10:duration=2",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
        "-c:v", "mpeg4", "-c:a", "aac", "-shortest", str(path),
    ], check=True, capture_output=True)


def frame_size(path: Path) -> tuple[int, int]:
    stream = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_streams", "-of", "json", str(path)]))["streams"][0]
    return stream["width"], stream["height"]


class ImportPortraitShortSideTest(unittest.TestCase):
    def fit(self, width: int, height: int, max_bytes: int = 64 * 1024 * 1024) -> tuple[int, int]:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = root / "download.mp4"
            source(path, width, height)
            output = _fit(path, root, max_bytes, 60_000)
            self.assertEqual(output.name, "encoded.mp4")
            return frame_size(output)

    def test_portrait_source_keeps_its_short_side_tier(self):
        # 720x1280 is already the size every 9:16 render is scaled to.
        self.assertEqual(self.fit(720, 1280), (720, 1280))
        self.assertEqual(self.fit(1080, 1920), (720, 1280))
        # A lower bitrate tier caps the short side the same way.
        self.assertEqual(self.fit(1080, 1920, max_bytes=140_000), (360, 640))

    def test_landscape_and_small_sources_are_unchanged(self):
        self.assertEqual(self.fit(1920, 1080), (1280, 720))
        self.assertEqual(self.fit(1080, 1080), (720, 720))
        # A portrait source below the tier is never upscaled.
        self.assertEqual(self.fit(360, 640), (360, 640))


if __name__ == "__main__":
    unittest.main()
