"""A clip carries one audio track, the source's first, whatever the source carries, on every path."""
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


def two_track_source(path: Path) -> None:
    """One video and two AAC streams: a stereo first track and a 5.1 second one,
    as a recorder with separate tracks or a dual-language file carries."""
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
        "-f", "lavfi", "-i", "sine=frequency=880:duration=4",
        "-t", "4", "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-ac:a:0", "2", "-ac:a:1", "6", str(path),
    ], check=True, capture_output=True)


def two_track_source_default_second(path: Path) -> None:
    """As `two_track_source`, but the second track carries the default flag
    and the first does not — as a dual-language file or a recorder's
    separate tracks can. ffmpeg's own selection then takes the second
    stream, not the first."""
    subprocess.run([
        "ffmpeg", "-v", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=s=640x360:r=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
        "-f", "lavfi", "-i", "sine=frequency=880:duration=4",
        "-t", "4", "-map", "0:v:0", "-map", "1:a:0", "-map", "2:a:0",
        "-disposition:a:0", "0", "-disposition:a:1", "default",
        "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", "-ac:a:0", "2", "-ac:a:1", "6", str(path),
    ], check=True, capture_output=True)


def audio_streams(path: Path) -> list[int]:
    """Channel counts of the audio streams, in file order."""
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,channels", "-of", "json", str(path)]))["streams"]
    return [stream["channels"] for stream in streams if stream["codec_type"] == "audio"]


def stream_types(path: Path) -> list[str]:
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(path)]))["streams"]
    return [stream["codec_type"] for stream in streams]


def fake_main() -> types.ModuleType:
    """Stand-in for OpenShorts' `main`: `_render` imports it to verticalise the cut.

    The real module lives outside this repo (pinned in the worker image); the
    stub only materialises the rendered file so `_render` can finish, copying
    the cut when it exists so the uploaded bytes are the real encode.
    """
    main = types.ModuleType("main")

    def process_video_to_vertical(src, dst, **kwargs):
        if Path(src).exists():
            shutil.copy(src, dst)
        else:
            Path(dst).write_bytes(b"fake-render")

    main.process_video_to_vertical = process_video_to_vertical
    return main


class AudioMapTest(unittest.TestCase):
    """The commands name one audio stream; ffmpeg's `0:a` names every one."""

    def test_every_render_command_maps_the_first_audio_stream_only(self):
        fake = types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
        clip = {"in_ms": 500, "out_ms": 3500, "framing": "manual", "captions": []}
        commands = []
        with tempfile.TemporaryDirectory() as d, patch.object(runner.subprocess, "run", return_value=fake) as run, \
                patch.object(framing, "reframe_clip", return_value="whole_frame"), \
                patch.dict(sys.modules, {"main": fake_main()}), \
                patch.object(runner, "_put"):
            for mode in ("manual", "contain"):
                clip["framing"] = mode
                runner._encode_vertical(Path(d) / "source.mp4", Path(d) / f"{mode}.mp4", clip, 640, 360)
            framing._whole_frame(Path(d) / "in.mp4", Path(d) / "out.mp4")
            # `_render`'s cut is the only input to verticalisation, so its
            # ffmpeg command belongs in this list too.
            runner._render(Path(d) / "source.mp4", [{"in_ms": 500, "out_ms": 3500}],
                           {"aspect": "9:16", "clip_put_urls": ["https://example.invalid/x"]}, d)
            commands = [call[0][0] for call in run.call_args_list]
        self.assertEqual(len(commands), 5)
        for argv in commands:
            maps = [argv[i + 1] for i, argument in enumerate(argv) if argument == "-map"]
            self.assertEqual(maps, ["0:v:0", "0:a:0?"], argv)
            self.assertIn("-pix_fmt", argv)
            self.assertEqual(argv[argv.index("-pix_fmt") + 1], "yuv420p", argv)


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required")
class OneAudioTrackTest(unittest.TestCase):
    def test_renders_keep_the_first_audio_track_of_a_two_track_source(self):
        # ffmpeg's own selection would take the 5.1 second stream (the most
        # channels); the contain and auto cut took both.
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            two_track_source(source)
            self.assertEqual(audio_streams(source), [2, 6])
            for mode in ("manual", "contain"):
                out = Path(d) / f"{mode}.mp4"
                runner._encode_vertical(source, out, {"in_ms": 500, "out_ms": 3500, "framing": mode,
                    "captions": []}, 640, 360)
                self.assertEqual(audio_streams(out), [2], mode)

    def test_whole_frame_pass_keeps_the_first_audio_track_of_a_two_track_input(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            two_track_source(source)
            out = Path(d) / "whole.mp4"
            framing._whole_frame(source, out)
            self.assertEqual(audio_streams(out), [2])

    def test_render_cut_keeps_the_first_audio_track_of_a_two_track_source(self):
        # ffmpeg's own selection would take the default-flagged 5.1 second
        # stream; `_render`'s cut is the only input to verticalisation, so a
        # wrong track here reaches the delivered clip.
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "source.mp4"
            two_track_source_default_second(source)
            self.assertEqual(audio_streams(source), [2, 6])
            cut = Path(d) / "cut-0.mp4"
            with patch.dict(sys.modules, {"main": fake_main()}), patch.object(runner, "_put"):
                runner._render(source, [{"in_ms": 500, "out_ms": 3500}],
                               {"aspect": "9:16", "clip_put_urls": ["https://example.invalid/x"]}, d)
            self.assertEqual(audio_streams(cut), [2])

    def test_silent_sources_still_render_without_audio(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "silent.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=2",
                "-c:v", "libx264", "-preset", "veryfast", str(source),
            ], check=True, capture_output=True)
            out = Path(d) / "contain.mp4"
            runner._encode_vertical(source, out, {"in_ms": 0, "out_ms": 1500, "framing": "contain",
                "captions": []}, 320, 180)
            self.assertEqual(stream_types(out), ["video"])


if __name__ == "__main__":
    unittest.main()
