"""A source exactly at the duration cap survives the re-encode path.

The AAC encoder pads the final frame (1024 samples), so re-encoding a
source that sits exactly at max_duration_ms produced a container a few
milliseconds over the cap and _fit refused it with IMPORT_TOO_LONG --
even though the source itself was within the limit. The re-encode pass
must trim the audio to the cap instead of rejecting the import.
"""
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _duration_ms, _fit, _probe
from spawn_clipper.policy import PolicyError


def at_cap_source(path: Path) -> None:
    # yuv422p forces the re-encode path; 3.000s exactly at the cap below.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=3",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv422p",
        "-c:a", "aac", "-shortest", "-f", "mp4", str(path),
    ], check=True, capture_output=True)


def _lie_about_duration(path: Path, claimed_seconds: int = 1) -> None:
    # Same header patch as test_import_fit_lying_duration: mvhd/mdhd/tkhd
    # claim claimed_seconds while the samples keep their real length.
    data = bytearray(path.read_bytes())
    moov_end = data.find(b"mdat") - 4
    assert moov_end > 0
    for name, timescale_off, duration_off in ((b"mvhd", 20, 24), (b"mdhd", 20, 24)):
        start = 0
        while True:
            found = data.find(name, start, moov_end)
            if found < 0:
                break
            box = found - 4
            timescale = struct.unpack(">I", data[box + timescale_off:box + timescale_off + 4])[0]
            struct.pack_into(">I", data, box + duration_off, timescale * claimed_seconds)
            start = found + 4
    start = 0
    while True:
        found = data.find(b"tkhd", start, moov_end)
        if found < 0:
            break
        struct.pack_into(">I", data, found - 4 + 28, 1000 * claimed_seconds)
        start = found + 4
    path.write_bytes(bytes(data))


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

    def test_long_audio_behind_lying_header_is_still_refused(self):
        # The padding trim must not silently shorten real audio: the video
        # sits inside the cap, but the audio samples run to 12s behind a
        # 1s container header, so the source is over the 2s cap and must
        # be refused, not trimmed to it.
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "download.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y",
                "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
                "-c:v", "mpeg4", "-c:a", "aac",
                "-movflags", "+faststart", "-f", "mp4", str(source),
            ], check=True, capture_output=True)
            _lie_about_duration(source, claimed_seconds=1)
            self.assertEqual(_duration_ms(_probe(source)), 1000)
            with self.assertRaises(PolicyError) as caught:
                _fit(source, root, 8 * 1024 * 1024, 2_000)
            self.assertEqual(caught.exception.code, "IMPORT_TOO_LONG")


if __name__ == "__main__":
    unittest.main()
