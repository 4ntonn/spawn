"""A source whose container headers lie about its duration must not be
fitted as if it were short: ffprobe reports the header duration, but
ffmpeg encodes every sample, so a 1-second header on a long file would
otherwise drive a full-length encode at a short clip's bitrate (and
_fit would return it as fitted) before run_import's final probe
refused it.
"""

import struct
import subprocess
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.importer import _fit, _probe, _duration_ms
from spawn_clipper.policy import PolicyError


def _lie_about_duration(path: Path, claimed_seconds: int = 1) -> None:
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
        # tkhd duration is in movie timescale (1000 in these fixtures).
        struct.pack_into(">I", data, found - 4 + 28, 1000 * claimed_seconds)
        start = found + 4
    path.write_bytes(bytes(data))


def _make_source(root: Path, video_codec: str) -> Path:
    source = root / "source.mp4"
    subprocess.run(
        [
            "ffmpeg", "-v", "error", "-y",
            "-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=12",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=12",
            "-c:v", video_codec, "-c:a", "aac", "-shortest",
            "-movflags", "+faststart", str(source),
        ],
        check=True,
    )
    _lie_about_duration(source, claimed_seconds=1)
    # The headers now claim one second; the samples still run twelve.
    assert _duration_ms(_probe(source)) == 1000
    return source


class LyingDurationFitTest(unittest.TestCase):
    def test_reencode_path_refuses_a_source_longer_than_the_cap(self):
        # mpeg4 is not h264, so _fit takes the libx264 re-encode path.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = _make_source(root, "mpeg4")
            with self.assertRaises(PolicyError) as caught:
                _fit(source, root, 8 * 1024 * 1024, 2_000)
            self.assertEqual(caught.exception.code, "IMPORT_TOO_LONG")

    def test_copy_path_refuses_a_source_longer_than_the_cap(self):
        # h264/yuv420p + aac within the byte cap takes the stream-copy path.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = _make_source(root, "libx264")
            with self.assertRaises(PolicyError) as caught:
                _fit(source, root, 8 * 1024 * 1024, 2_000)
            self.assertEqual(caught.exception.code, "IMPORT_TOO_LONG")


if __name__ == "__main__":
    unittest.main()
