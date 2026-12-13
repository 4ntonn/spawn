"""ffmpeg encode output is discarded, never buffered whole in memory.

Every encode call site ran ffmpeg with ``capture_output=True`` and then
ignored the captured bytes. A crafted source can make ffmpeg emit error
output for the whole encode (the importer allows 35 minutes), and
``capture_output`` buffers all of it in the worker's memory before the
result is thrown away. The encodes now send stdout/stderr to DEVNULL;
ffprobe calls keep capturing only the stdout they parse (see
test_import_probe_bounded.py).
"""

import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import framing, importer, runner


class FfmpegOutputDiscardedTest(unittest.TestCase):
    def assert_discarded(self, run):
        self.assertTrue(run.call_args_list, "ffmpeg was not invoked")
        for call in run.call_args_list:
            self.assertEqual(call.kwargs.get("stdout"), subprocess.DEVNULL, call)
            self.assertEqual(call.kwargs.get("stderr"), subprocess.DEVNULL, call)
            self.assertNotIn("capture_output", call.kwargs, call)

    def test_importer_ffmpeg_discards_output(self):
        with mock.patch.object(importer.subprocess, "run") as run:
            importer._ffmpeg(["-i", "source.mp4", "out.mp4"])
        self.assert_discarded(run)

    def test_framing_whole_frame_discards_output(self):
        with mock.patch.object(framing.subprocess, "run") as run:
            framing._whole_frame(Path("source.mp4"), Path("out.mp4"))
        self.assert_discarded(run)

    def test_runner_manual_encode_discards_output(self):
        with tempfile.TemporaryDirectory() as work:
            output = Path(work) / "vertical.mp4"
            clip = {"in_ms": 0, "out_ms": 1000, "aspect": "16:9", "framing": "manual"}
            with mock.patch.object(runner.subprocess, "run") as run:
                runner._encode_vertical(Path(work) / "source.mp4", output, clip, 1280, 720)
        self.assert_discarded(run)

    def test_runner_framed_encode_discards_output(self):
        with tempfile.TemporaryDirectory() as work:
            output = Path(work) / "vertical.mp4"
            clip = {"in_ms": 0, "out_ms": 1000, "aspect": "9:16", "framing": "contain"}
            with mock.patch.object(runner.subprocess, "run") as run, mock.patch.object(
                framing, "reframe_clip", return_value="contain"
            ):
                runner._encode_vertical(Path(work) / "source.mp4", output, clip, 1280, 720)
        self.assertEqual(len(run.call_args_list), 2)
        self.assert_discarded(run)

    def test_runner_render_discards_output(self):
        fake_main = types.SimpleNamespace(
            process_video_to_vertical=lambda cut, rendered, aspect_ratio, watermark: Path(
                rendered
            ).write_bytes(b"render")
        )
        with tempfile.TemporaryDirectory() as work:
            job = {"clip_put_urls": ["https://example.invalid/put"], "aspect": "9:16"}
            clips = [{"in_ms": 0, "out_ms": 1000}]
            with mock.patch.object(runner.subprocess, "run") as run, mock.patch.object(
                runner, "_put"
            ), mock.patch.dict(sys.modules, {"main": fake_main}):
                runner._render(Path(work) / "source.mp4", clips, job, work)
        self.assert_discarded(run)


if __name__ == "__main__":
    unittest.main()
