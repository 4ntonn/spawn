import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.policy import PolicyError
from spawn_clipper.runner import _assert_render_output, _encode_vertical


@unittest.skipUnless(
    shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required"
)
class RenderOutputDurationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.source = self.root / "source.mp4"
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                "-i", "color=black:s=720x1280:r=30:d=3",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                str(self.source),
            ],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
        )

    def render(self, in_ms, out_ms):
        output = self.root / f"clip-{in_ms}-{out_ms}.mp4"
        clip = {
            "in_ms": in_ms,
            "out_ms": out_ms,
            "crop": {"x": 0, "y": 0, "width": 1, "height": 1},
        }
        _encode_vertical(self.source, output, clip, 720, 1280)
        return output

    def test_clip_beyond_source_end_is_refused(self):
        output = self.render(10_000, 13_000)
        with self.assertRaises(PolicyError) as caught:
            _assert_render_output(output, 3_000)
        self.assertEqual(caught.exception.code, "RENDER_FAILED")

    def test_clip_past_source_end_is_refused(self):
        output = self.render(2_000, 10_000)
        with self.assertRaises(PolicyError) as caught:
            _assert_render_output(output, 8_000)
        self.assertEqual(caught.exception.code, "RENDER_FAILED")

    def test_full_source_clip_passes(self):
        output = self.render(0, 3_000)
        self.assertIsNone(_assert_render_output(output, 3_000))

    def test_tail_clip_passes(self):
        output = self.render(2_000, 3_000)
        self.assertIsNone(_assert_render_output(output, 1_000))


if __name__ == "__main__":
    unittest.main()
