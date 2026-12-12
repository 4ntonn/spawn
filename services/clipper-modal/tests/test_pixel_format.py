"""A delivered clip is 8-bit 4:2:0 H.264 whatever bit depth or chroma the source stores."""
import contextlib
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper.runner import _encode_vertical

# What libx264 writes from a 10-bit or 4:2:2/4:4:4 source when the pixel format
# is not pinned. Browsers, phones and social platforms decode none of them.
UNDELIVERABLE_PROFILES = ("High 10", "High 4:2:2", "High 4:4:4 Predictive")
SOURCE_FORMATS = ("yuv420p10le", "yuv422p", "yuv444p")
FRAME_SIZES = {"manual": (720, 1280), "contain": (1080, 1920), "auto": (1080, 1920)}


def _libx264_formats():
    listing = subprocess.run(["ffmpeg", "-hide_banner", "-h", "encoder=libx264"],
                             capture_output=True, text=True, check=True).stdout
    for line in listing.splitlines():
        if "Supported pixel formats" in line:
            return set(line.split(":", 1)[1].split())
    return set()


def _video(path: Path) -> dict:
    probe = json.loads(subprocess.run([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=profile,pix_fmt,width,height", "-of", "json", str(path),
    ], check=True, capture_output=True, text=True).stdout)
    return probe["streams"][0]


def _source(path: Path, pix_fmt: str) -> dict:
    """A two-second 960x540 H.264 file stored in ``pix_fmt``, with a tone."""
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=960x540:rate=15",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-t", "2", "-c:v", "libx264",
        "-preset", "ultrafast", "-pix_fmt", pix_fmt, "-c:a", "aac", "-shortest", str(path),
    ], check=True, capture_output=True)
    return _video(path)


class DeliverablePixelFormatTest(unittest.TestCase):
    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
    def test_clips_are_8_bit_420_from_10_bit_and_422_444_sources(self):
        formats = _libx264_formats() & set(SOURCE_FORMATS)
        if not formats:
            self.skipTest("the local libx264 encodes none of " + ", ".join(SOURCE_FORMATS))
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            for pix_fmt in SOURCE_FORMATS:
                if pix_fmt not in formats:
                    continue
                source = p / f"source-{pix_fmt}.mp4"
                stored = _source(source, pix_fmt)
                with self.subTest(source=f"{stored['profile']} {pix_fmt}"):
                    # The fixture is the kind of source whose format used to leak through.
                    self.assertIn(stored["profile"], UNDELIVERABLE_PROFILES)
                    self.assertEqual(stored["pix_fmt"], pix_fmt)
                    for framing in ("manual", "contain"):
                        out = p / f"clip-{pix_fmt}-{framing}.mp4"
                        _encode_vertical(source, out, {"in_ms": 300, "out_ms": 1500,
                            "framing": framing, "captions": []}, 960, 540)
                        video = _video(out)
                        self.assertEqual((video["width"], video["height"]), FRAME_SIZES[framing])
                        self.assertEqual(video["pix_fmt"], "yuv420p")
                        self.assertNotIn(video["profile"], UNDELIVERABLE_PROFILES)
                        # And it decodes cleanly as delivered.
                        subprocess.run(["ffmpeg", "-v", "error", "-i", str(out), "-f", "null", "-"],
                                       check=True, capture_output=True)

    def test_every_encode_on_the_render_path_pins_the_deliverable_format(self):
        # The tracking engine needs the GPU image; stub it so the auto path's
        # own commands are checked too. One patch covers runner and framing.
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)
            def reframer(source, output, core, mode):
                output.write_bytes(b"fixture")
                return "scene_face_tracking"
            for framing in FRAME_SIZES:
                # contain reaches the real _whole_frame; only auto needs the engine stubbed.
                engine = (patch("spawn_clipper.framing.reframe_clip", side_effect=reframer)
                          if framing == "auto" else contextlib.nullcontext())
                with self.subTest(framing=framing), \
                        patch("spawn_clipper.runner.subprocess.run") as run, engine:
                    _encode_vertical(p / "source", p / f"out-{framing}.mp4", {"in_ms": 300, "out_ms": 1500,
                        "framing": framing, "captions": []}, 960, 540)
                    encodes = [list(c.args[0]) for c in run.call_args_list if "libx264" in c.args[0]]
                    self.assertEqual(len(encodes), {"manual": 1, "contain": 3, "auto": 2}[framing])
                    for argv in encodes:
                        self.assertEqual(argv[argv.index("-pix_fmt") + 1], "yuv420p", argv)
                        # An output option: after the input it converts, before the file it writes.
                        self.assertGreater(argv.index("-pix_fmt"), argv.index("-i"))
                    # The delivered file carries its moov up front, so a
                    # browser can start playing before the whole clip has
                    # downloaded; intermediate cuts are re-read locally and
                    # do not need it.
                    final = encodes[-1]
                    self.assertEqual(final[final.index("-movflags") + 1], "+faststart", final)


if __name__ == "__main__":
    unittest.main()
