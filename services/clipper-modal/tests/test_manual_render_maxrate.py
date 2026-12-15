"""The manual render encode is bounded like the auto/contain deliverable.

Auto/contain and whole-frame encodes cap the deliverable at
``-maxrate 6M -bufsize 12M`` so a noisy 60-second clip stays under the
64 MiB render cap. The manual path set no maxrate, so the same clip
encoded far past the cap and was only refused by ``_read_render`` after
the full encode.
"""
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper import runner


def noisy_source(path: Path, seconds: int = 4) -> None:
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", f"nullsrc=s=720x1280:r=15:d={seconds}",
        "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
        "-filter:v", "noise=alls=100:allf=t+u",
        "-t", str(seconds), "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
        "-c:a", "aac", str(path),
    ], check=True, capture_output=True)


class ManualRenderMaxrateTest(unittest.TestCase):
    def test_noisy_manual_render_stays_within_the_deliverable_bitrate(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            output = Path(d) / "clip.mp4"
            noisy_source(source)
            clip = {"in_ms": 0, "out_ms": 4000, "framing": "manual", "captions": []}
            runner._encode_vertical(source, output, clip, 720, 1280)
            size = output.stat().st_size
            # 4 s at the 6 Mbit/s deliverable cap is 3 MB; the 12 Mbit
            # VBV buffer and AAC audio add a little burst headroom. An
            # uncapped noisy encode runs to tens of megabytes here.
            self.assertLessEqual(size, 8 * 1024 * 1024, f"manual render was {size} bytes")


if __name__ == "__main__":
    unittest.main()
