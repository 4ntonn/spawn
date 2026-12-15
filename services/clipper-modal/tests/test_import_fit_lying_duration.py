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

from unittest import mock

from spawn_clipper import importer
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

    def test_reencode_refits_at_the_actual_duration_when_within_the_cap(self):
        # The samples run 12s, inside a 30s cap, but the 1s header makes
        # the first re-encode attempts use a 1-second clip's bitrate and
        # overshoot a 400 KiB byte cap. At the actual duration the rate
        # that fits is ~181 kbps, above the 120 kbps minimum, so the
        # import is fittable and must not end in IMPORT_TOO_LARGE.
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = _make_source(root, "mpeg4")
            fitted = _fit(source, root, 400 * 1024, 30_000)
            self.assertLessEqual(fitted.stat().st_size, 400 * 1024)
            self.assertGreater(_duration_ms(_probe(fitted)), 10_000)

    def test_refit_overshoot_falls_back_to_a_lower_rate(self):
        # The refit rate is computed with 0.9 size headroom, but libx264
        # single-pass with -maxrate 1.2x can overshoot that headroom.
        # When the refit-rate encode itself overshoots the cap, _fit
        # must queue the same 0.8 fallback the first rate pair uses
        # instead of ending in IMPORT_TOO_LARGE while a lower rate fits.
        # Stub encoder: every encode overshoots its nominal size by 12%
        # over the actual 12s. Header claims 1s, cap 400 KiB, no audio:
        # attempts 2500 and 2000 overshoot, refit 245 yields 411,600
        # bytes (over the 409,600 cap), 0.8*245=196 yields 329,280.
        attempts = []

        def fake_ffmpeg(args):
            rate = int(args[args.index("-b:v") + 1].removesuffix("k"))
            attempts.append(rate)
            Path(args[-1]).write_bytes(b"\0" * int(rate * 1000 * 12 / 8 * 1.12))

        def fake_probe(path, entries=None):
            if Path(path).name == "encoded.mp4":
                return {"format": {"duration": "12.0"}, "streams": []}
            return {
                "format": {"duration": "1.0"},
                "streams": [{"codec_type": "video", "codec_name": "mpeg4", "index": 0}],
            }

        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            source = root / "source.mp4"
            source.write_bytes(b"\0" * 1024)
            with mock.patch.object(importer, "_ffmpeg", fake_ffmpeg), mock.patch.object(
                importer, "_probe", fake_probe
            ):
                fitted = _fit(source, root, 400 * 1024, 30_000)
            self.assertLessEqual(fitted.stat().st_size, 400 * 1024)
            self.assertEqual(attempts, [2500, 2000, 245, 196])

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
