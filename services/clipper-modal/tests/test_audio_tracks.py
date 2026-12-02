"""A clip carries one audio track, the source's first, whatever the source carries, on every path."""
import json
import shutil
import subprocess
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


def audio_streams(path: Path) -> list[int]:
    """Channel counts of the audio streams, in file order."""
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type,channels", "-of", "json", str(path)]))["streams"]
    return [stream["channels"] for stream in streams if stream["codec_type"] == "audio"]


def stream_types(path: Path) -> list[str]:
    streams = json.loads(subprocess.check_output([
        "ffprobe", "-v", "error", "-show_entries", "stream=codec_type", "-of", "json", str(path)]))["streams"]
    return [stream["codec_type"] for stream in streams]


class AudioMapTest(unittest.TestCase):
    """The commands name one audio stream; ffmpeg's `0:a` names every one."""

    def test_every_render_command_maps_the_first_audio_stream_only(self):
        fake = types.SimpleNamespace(returncode=0, stdout=b"", stderr=b"")
        clip = {"in_ms": 500, "out_ms": 3500, "framing": "manual", "captions": []}
        commands = []
        with tempfile.TemporaryDirectory() as d, patch.object(runner.subprocess, "run", return_value=fake) as run, \
                patch.object(framing, "reframe_clip", return_value="whole_frame"):
            for mode in ("manual", "contain"):
                clip["framing"] = mode
                runner._encode_vertical(Path(d) / "source.mp4", Path(d) / f"{mode}.mp4", clip, 640, 360)
            framing._whole_frame(Path(d) / "in.mp4", Path(d) / "out.mp4")
            commands = [call[0][0] for call in run.call_args_list]
        self.assertEqual(len(commands), 4)
        for argv in commands:
            maps = [argv[i + 1] for i, argument in enumerate(argv) if argument == "-map"]
            self.assertEqual(maps, ["0:v:0", "0:a:0?"], argv)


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
