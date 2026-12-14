"""A rendered clip carries none of the source's metadata, on every path.

The importer strips metadata (`-map_metadata -1`), but the render encodes
did not: a phone recording's GPS `location`, title and comment tags, and its
chapters, were copied into the 9:16 MP4 the owner then shares.
"""
import json
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import framing, runner


def tagged_source(path: Path) -> None:
    """A short clip carrying the tags a phone recording carries, plus chapters."""
    chapters = path.with_suffix(".ffmeta")
    chapters.write_text(
        ";FFMETADATA1\n"
        "title=Private home video\n"
        "comment=secret note\n"
        "location=+37.4215-122.0840/\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=At home\n"
        "[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=3000\ntitle=Later chapter\n",
        encoding="utf-8",
    )
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=s=640x360:r=15",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-i", str(chapters),
        "-t", "3", "-map", "0:v:0", "-map", "1:a:0", "-map_metadata", "2",
        "-map_chapters", "2",
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", str(path),
    ], check=True, capture_output=True)


def format_tags_and_chapters(path: Path) -> tuple[dict, list]:
    probe = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "format_tags:chapter_tags",
        "-of", "json", str(path)]))
    return probe.get("format", {}).get("tags", {}), probe.get("chapters", [])


def fake_main() -> types.ModuleType:
    main = types.ModuleType("main")

    def process_video_to_vertical(src, dst, **kwargs):
        if Path(src).exists():
            shutil.copy(src, dst)
        else:
            Path(dst).write_bytes(b"fake-render")

    main.process_video_to_vertical = process_video_to_vertical
    return main


class RenderMetadataCommandTest(unittest.TestCase):
    def test_every_render_command_strips_metadata_and_chapters(self):
        fake = types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
        clip = {"in_ms": 500, "out_ms": 2500, "framing": "manual", "captions": []}
        with tempfile.TemporaryDirectory() as d, patch.object(runner.subprocess, "run", return_value=fake) as run, \
                patch.object(framing, "reframe_clip", return_value="whole_frame"), \
                patch.dict(sys.modules, {"main": fake_main()}), \
                patch.object(runner, "_put"):
            for mode in ("manual", "contain"):
                clip["framing"] = mode
                runner._encode_vertical(Path(d) / "source.mp4", Path(d) / f"{mode}.mp4", clip, 640, 360)
            framing._whole_frame(Path(d) / "in.mp4", Path(d) / "out.mp4")
            runner._render(Path(d) / "source.mp4", [{"in_ms": 500, "out_ms": 2500}],
                           {"aspect": "9:16", "clip_put_urls": ["https://example.com/x"]}, d)
            commands = [call[0][0] for call in run.call_args_list]
        self.assertEqual(len(commands), 5)
        for argv in commands:
            for flag in ("-map_metadata", "-map_chapters"):
                self.assertIn(flag, argv, argv)
                self.assertEqual(argv[argv.index(flag) + 1], "-1", argv)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class RenderMetadataTest(unittest.TestCase):
    def test_renders_drop_source_tags_and_chapters(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            tagged_source(source)
            tags, chapters = format_tags_and_chapters(source)
            self.assertEqual(tags.get("location"), "+37.4215-122.0840/")
            self.assertEqual(len(chapters), 2)
            for mode in ("manual", "contain"):
                out = Path(d) / f"{mode}.mp4"
                runner._encode_vertical(source, out, {"in_ms": 500, "out_ms": 2500,
                    "framing": mode, "captions": []}, 640, 360)
                tags, chapters = format_tags_and_chapters(out)
                for leaked in ("location", "location-eng", "title", "comment"):
                    self.assertNotIn(leaked, tags, (mode, tags))
                self.assertEqual(chapters, [], mode)


if __name__ == "__main__":
    unittest.main()
