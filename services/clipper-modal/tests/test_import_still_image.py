import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import importer
from spawn_clipper.policy import PolicyError


class ImportStillImageTests(unittest.TestCase):
    def setUp(self):
        if shutil.which("ffmpeg") is None:
            self.skipTest("ffmpeg is required")
        self._tmpdir = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmpdir.cleanup)
        root = Path(self._tmpdir.name)
        self.still = root / "cover.jpg"
        self.video = root / "clip.mp4"
        self.gif = root / "anim.gif"
        self._generate(
            self.still,
            "-f",
            "lavfi",
            "-i",
            "color=c=red:size=320x240",
            "-frames:v",
            "1",
        )
        self._generate(
            self.video,
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=3:size=320x240:rate=25",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:duration=3",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-shortest",
        )
        self._generate(
            self.gif,
            "-f",
            "lavfi",
            "-i",
            "testsrc=duration=2:size=320x240:rate=10",
            "-c:v",
            "gif",
            "-loop",
            "0",
        )

    def _generate(self, path, *args):
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-y",
                *args,
                str(path),
            ],
            check=True,
        )

    def _run_import(self, source):
        def fetch(url, dest):
            shutil.copyfile(source, dest)
            return dest

        job = {
            "job_id": "still-image-test",
            "source_url": f"https://cdn.example.com/{source.name}",
            "put_url": "https://upload.example.com/source.mp4",
            "max_duration_ms": 60000,
            "max_bytes": 10 * 1024 * 1024,
        }
        with (
            mock.patch.object(importer, "refuse_publish_environment"),
            mock.patch.object(
                importer,
                "classify_import_url",
                return_value=("direct", "direct", ()),
            ),
            mock.patch.object(importer, "assert_direct_source_url"),
            mock.patch.object(importer, "_fetch_direct", side_effect=fetch),
            mock.patch.object(importer, "_put_file") as put,
        ):
            self.put = put
            return importer.run_import(job)

    def test_still_jpeg_is_refused_without_upload(self):
        with self.assertRaises(PolicyError) as caught:
            self._run_import(self.still)
        self.assertEqual(caught.exception.code, "IMPORT_FORMAT_UNSUPPORTED")
        self.put.assert_not_called()

    def test_three_second_video_still_imports(self):
        result = self._run_import(self.video)
        self.assertEqual(result["mime_type"], "video/mp4")
        self.assertGreaterEqual(result["duration_ms"], 2500)
        self.assertLessEqual(result["duration_ms"], 3500)
        self.put.assert_called_once()

    def test_animated_gif_still_imports(self):
        result = self._run_import(self.gif)
        self.assertEqual(result["mime_type"], "video/mp4")
        self.assertGreaterEqual(result["duration_ms"], 1500)
        self.assertLessEqual(result["duration_ms"], 2600)
        self.put.assert_called_once()


if __name__ == "__main__":
    unittest.main()
