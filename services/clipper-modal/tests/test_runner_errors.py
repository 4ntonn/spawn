import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from spawn_clipper import runner
from spawn_clipper.policy import PolicyError, assert_direct_source_url


class DirectUrlAndRunnerErrorsTest(unittest.TestCase):
    def test_direct_source_url_rejects_control_chars_spaces_and_empty_userinfo(self):
        for bad in (
            "https://r2.example.com/source\n",
            "https://r2.example.com/source bad",
            "https://@r2.example.com/source",
            "https://r2.example.com/source\x7f",
        ):
            with self.subTest(url=bad):
                with self.assertRaises(PolicyError) as caught:
                    assert_direct_source_url(bad)
                self.assertEqual(caught.exception.code, "URL_INGEST_DISABLED")

    def test_download_maps_httpx_error_to_source_fetch_failed(self):
        with (
            tempfile.TemporaryDirectory() as tmpdir,
            mock.patch.object(runner, "pinned_target", return_value=("https://93.184.216.34/source.mp4", "r2.example.com")),
            mock.patch.object(httpx.Client, "send", side_effect=httpx.ConnectError("reset")),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._download("https://r2.example.com/source.mp4", Path(tmpdir) / "s.mp4", 10, "0" * 64)
            self.assertEqual(caught.exception.code, "SOURCE_FETCH_FAILED")

    def test_put_maps_httpx_error_to_suggestion_upload_failed(self):
        with (
            mock.patch.object(runner, "pinned_target", return_value=("https://93.184.216.34/out.json", "r2.example.com")),
            mock.patch.object(httpx.Client, "send", side_effect=httpx.ReadTimeout("timeout")),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._put("https://r2.example.com/out.json", b"{}", "application/json")
            self.assertEqual(caught.exception.code, "SUGGESTION_UPLOAD_FAILED")

    def test_probe_size_maps_non_integer_dimensions_to_render_failed(self):
        fake = subprocess.CompletedProcess(args=["ffprobe"], returncode=0, stdout="N/AxN/A\n", stderr="")
        with mock.patch.object(subprocess, "run", return_value=fake):
            with self.assertRaises(PolicyError) as caught:
                runner._probe_size(Path("corrupt.mp4"))
            self.assertEqual(caught.exception.code, "RENDER_FAILED")


if __name__ == "__main__":
    unittest.main()
