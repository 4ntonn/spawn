import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock
import json
from types import SimpleNamespace

from spawn_clipper.policy import PolicyError
from spawn_clipper.runner import _assert_render_output, _encode_vertical
from spawn_clipper import runner


class RenderProbeFailureTests(unittest.TestCase):
    def test_probe_failure_audio_only_nonfinite_and_zero_duration_are_refused(self):
        documents = [({},0),({"streams":[{"codec_type":"audio","duration":"1"}]},0)]
        for duration in ("NaN","Infinity","-Infinity","0","-1","0.1"):
            documents.append(({"streams":[{"codec_type":"video","duration":duration}]},0))
        documents.append(({"streams":[{"codec_type":"video","duration":"1"}]},1))
        for document,code in documents:
            result=SimpleNamespace(stdout=json.dumps(document),returncode=code)
            with self.subTest(document=document,code=code), mock.patch.object(runner.subprocess,"run",return_value=result):
                with self.assertRaises(PolicyError) as caught:
                    _assert_render_output(Path("clip.mp4"),1000)
                self.assertEqual(caught.exception.code,"RENDER_FAILED")

    def test_missing_probe_is_a_render_failure(self):
        with mock.patch.object(runner.subprocess,"run",side_effect=FileNotFoundError("ffprobe")):
            with self.assertRaises(PolicyError) as caught:
                _assert_render_output(Path("clip.mp4"),1000)
            self.assertEqual(caught.exception.code,"RENDER_FAILED")

    def test_overlong_render_is_refused(self):
        # The reviewed range is the whole authority for the upload: a
        # video, audio track or container running past it carries
        # source the owner never chose, so it is refused like a short
        # render instead of being uploaded as the chosen clip.
        documents = [
            {"streams": [{"codec_type": "video", "duration": "10"}]},
            {"streams": [{"codec_type": "video", "duration": "1"},
                         {"codec_type": "audio", "duration": "10"}]},
            {"format": {"duration": "10"},
             "streams": [{"codec_type": "video", "duration": "1"}]},
            {"streams": [{"codec_type": "video", "duration": "1"},
                         {"codec_type": "audio", "duration": "NaN"}]},
        ]
        for document in documents:
            result = SimpleNamespace(stdout=json.dumps(document), returncode=0)
            with self.subTest(document=document), mock.patch.object(runner.subprocess, "run", return_value=result):
                with self.assertRaises(PolicyError) as caught:
                    _assert_render_output(Path("clip.mp4"), 1000)
                self.assertEqual(caught.exception.code, "RENDER_FAILED")

    def test_render_within_padding_tolerance_passes(self):
        # Frame/AAC padding past the range end, inside the same 250 ms
        # tolerance the short side gets, is still the chosen clip.
        document = {
            "format": {"duration": "1.24"},
            "streams": [{"codec_type": "video", "duration": "1.2"},
                        {"codec_type": "audio", "duration": "1.24"}],
        }
        result = SimpleNamespace(stdout=json.dumps(document), returncode=0)
        with mock.patch.object(runner.subprocess, "run", return_value=result):
            self.assertIsNone(_assert_render_output(Path("clip.mp4"), 1000))

    def test_short_render_is_never_uploaded(self):
        job={"job_id":"short-render","source_get_url":"https://example.com/source","source_bytes":1,"source_sha256":"0"*64,
             "clips":[{"in_ms":0,"out_ms":1000,"put_url":"https://example.com/output"}]}
        with mock.patch.object(runner,"_download"), mock.patch.object(runner,"_probe_size",return_value=(720,1280)), \
             mock.patch.object(runner,"_encode_vertical",side_effect=lambda _src,out,*_args: out.write_bytes(b"bad")), \
             mock.patch.object(runner,"_assert_render_output",side_effect=PolicyError("RENDER_FAILED")), \
             mock.patch.object(runner,"_put") as put:
            with self.assertRaises(PolicyError): runner.render_chosen(job)
        put.assert_not_called()


@unittest.skipUnless(
    shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg and ffprobe are required"
)
class RenderOutputDurationTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.source = self.root / "source.mp4"
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi",
                "-i", "color=black:s=720x1280:r=30:d=3",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
                str(self.source),
            ],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=60,
        )

    def render(self, in_ms, out_ms):
        output = self.root / f"clip-{in_ms}-{out_ms}.mp4"
        clip = {
            "in_ms": in_ms,
            "out_ms": out_ms,
            "crop": {"x": 0, "y": 0, "width": 1, "height": 1},
        }
        _encode_vertical(self.source, output, clip, 720, 1280)
        return output

    def test_clip_beyond_source_end_is_refused(self):
        output = self.render(10_000, 13_000)
        with self.assertRaises(PolicyError) as caught:
            _assert_render_output(output, 3_000)
        self.assertEqual(caught.exception.code, "RENDER_FAILED")

    def test_clip_past_source_end_is_refused(self):
        output = self.render(2_000, 10_000)
        with self.assertRaises(PolicyError) as caught:
            _assert_render_output(output, 8_000)
        self.assertEqual(caught.exception.code, "RENDER_FAILED")

    def test_full_source_clip_passes(self):
        output = self.render(0, 3_000)
        self.assertIsNone(_assert_render_output(output, 3_000))

    def test_tail_clip_passes(self):
        output = self.render(2_000, 3_000)
        self.assertIsNone(_assert_render_output(output, 1_000))


if __name__ == "__main__":
    unittest.main()
