"""The importer probe must not buffer a crafted file's metadata whole.

``_probe`` only reads ``format.duration`` and each stream's index, codec
type/name, pixel format and attached-pic disposition, but it asked ffprobe
for ``-show_format -show_streams``: every metadata tag (a comment tag can
be as large as the 1 GiB download cap) plus every stream field, buffered
by ``capture_output`` and then duplicated by ``json.loads``. The stderr
half of that capture is never read at all, so a source that makes ffprobe
emit errors for the whole 120 s probe buffers those too -- the same
discarded-output buffering the ffmpeg encodes already avoid. The runner
probes discard stderr the same way; their stdout is already entry-bounded.
"""

import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import importer, runner


class ProbeBoundedTest(unittest.TestCase):
    def assert_stderr_discarded(self, run):
        self.assertTrue(run.call_args_list, "ffprobe was not invoked")
        for call in run.call_args_list:
            self.assertEqual(call.kwargs.get("stdout"), subprocess.PIPE, call)
            self.assertEqual(call.kwargs.get("stderr"), subprocess.DEVNULL, call)
            self.assertNotIn("capture_output", call.kwargs, call)

    def test_importer_probe_asks_only_for_the_fields_it_reads(self):
        done = mock.Mock(
            stdout=json.dumps({"format": {"duration": "1.0"}, "streams": []}).encode(),
            returncode=0,
        )
        with mock.patch.object(importer.subprocess, "run", return_value=done) as run:
            importer._probe(Path("download.mp4"))
        argv = list(run.call_args[0][0])
        self.assertNotIn("-show_format", argv)
        self.assertNotIn("-show_streams", argv)
        self.assertIn("-show_entries", argv)
        entries = argv[argv.index("-show_entries") + 1]
        self.assertEqual(
            entries,
            "format=duration:stream=index,codec_type,codec_name,profile,pix_fmt"
            ":stream_disposition=attached_pic",
        )
        self.assert_stderr_discarded(run)

    def test_runner_probes_discard_stderr(self):
        size = mock.Mock(
            stdout=json.dumps({"streams": [{"width": 128, "height": 72}]}),
            returncode=0,
        )
        with mock.patch.object(runner.subprocess, "run", return_value=size) as run:
            self.assertEqual(runner._probe_size(Path("source.mp4")), (128, 72))
        self.assert_stderr_discarded(run)

        aspect = mock.Mock(
            stdout=json.dumps({"streams": [{"sample_aspect_ratio": "1:1"}]}),
            returncode=0,
        )
        with mock.patch.object(runner.subprocess, "run", return_value=aspect) as run:
            self.assertEqual(runner._sample_aspect_ratio(Path("source.mp4")), 1.0)
        self.assert_stderr_discarded(run)

    @unittest.skipUnless(
        shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg required"
    )
    def test_probe_of_huge_metadata_stays_small_and_keeps_used_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            metadata = root / "meta.txt"
            metadata.write_text(";FFMETADATA1\ncomment=" + "x" * 200_000 + "\n")
            media = root / "bigmeta.mp4"
            subprocess.run(
                [
                    "ffmpeg", "-v", "error", "-y",
                    "-f", "lavfi", "-i", "testsrc=duration=1:size=128x72:rate=10",
                    "-f", "lavfi", "-i", "sine=duration=1",
                    "-i", str(metadata), "-map_metadata", "2",
                    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-shortest", str(media),
                ],
                check=True, capture_output=True, timeout=60,
            )
            probe = importer._probe(media)
        self.assertLess(len(json.dumps(probe)), 2_000)
        self.assertEqual(importer._duration_ms(probe), 1000)
        video, audio = importer._streams(probe)
        self.assertEqual(video["codec_name"], "h264")
        self.assertEqual(video["pix_fmt"], "yuv420p")
        self.assertEqual(video["index"], 0)
        self.assertEqual(audio["codec_name"], "aac")


if __name__ == "__main__":
    unittest.main()
