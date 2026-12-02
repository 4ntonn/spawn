"""A WebM written while recording carries no duration; it is fitted, not refused."""
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _duration_ms, _fit, _probe
from spawn_clipper.policy import PolicyError


def recorded_webm(path: Path, seconds: int, video: bool = True) -> None:
    # Writing to a pipe leaves out the Duration element and the Cues index,
    # like a browser MediaRecorder or a live capture.
    inputs = ["-f", "lavfi", "-i", f"testsrc=size=320x240:rate=10:duration={seconds}"] if video else []
    codecs = ["-c:v", "libvpx", "-b:v", "200k"] if video else []
    with path.open("wb") as handle:
        subprocess.run([
            "ffmpeg", "-v", "error", "-y", *inputs,
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={seconds}",
            *codecs, "-c:a", "libopus", "-f", "webm", "pipe:1",
        ], check=True, stdout=handle, stderr=subprocess.PIPE)


class ImportUnknownDurationTest(unittest.TestCase):
    def test_source_without_a_duration_is_fitted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download"
            recorded_webm(source, 3)
            self.assertNotIn("duration", _probe(source)["format"])
            output = _fit(source, root, 8 * 1024 * 1024, 60_000)
            self.assertEqual(output.name, "encoded.mp4")
            self.assertAlmostEqual(_duration_ms(_probe(output)), 3000, delta=100)

    def test_duration_limit_still_applies(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download"
            recorded_webm(source, 3)
            with self.assertRaises(PolicyError) as caught:
                _fit(source, root, 8 * 1024 * 1024, 2_000)
            self.assertEqual(caught.exception.code, "IMPORT_TOO_LONG")
            self.assertFalse((root / "encoded.mp4").exists())

    def test_audio_only_source_is_still_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download"
            recorded_webm(source, 2, video=False)
            with self.assertRaises(PolicyError) as caught:
                _fit(source, root, 8 * 1024 * 1024, 60_000)
            self.assertEqual(caught.exception.code, "IMPORT_FORMAT_UNSUPPORTED")


if __name__ == "__main__":
    unittest.main()
