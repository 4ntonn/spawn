"""A source exactly at the duration cap survives the re-encode path.

The AAC encoder pads the final frame (1024 samples), so re-encoding a
source that sits exactly at max_duration_ms produced a container a few
milliseconds over the cap and _fit refused it with IMPORT_TOO_LONG --
even though the source itself was within the limit. The re-encode pass
must trim the audio to the cap instead of rejecting the import.
"""
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _duration_ms, _fit, _probe


def at_cap_source(path: Path) -> None:
    # yuv422p forces the re-encode path; 3.000s exactly at the cap below.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-c:a", "aac", "-shortest", "-f", "mp4", str(path),
    ], check=True, capture_output=True)


class ImportFitAacPaddingTest(unittest.TestCase):
    def test_source_exactly_at_cap_is_accepted_after_reencode(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download.mp4"
            at_cap_source(source)
            self.assertEqual(_duration_ms(_probe(source)), 3000)
            output = _fit(source, root, 10 * 1024 * 1024, 3000)
            self.assertEqual(output.name, "encoded.mp4")
            self.assertLessEqual(_duration_ms(_probe(output)), 3000)


if __name__ == "__main__":
    unittest.main()
