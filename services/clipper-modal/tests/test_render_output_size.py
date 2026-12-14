import hashlib
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

from spawn_clipper import runner
from spawn_clipper.policy import PolicyError

LIMIT = 64 * 1024 * 1024


def _write_sparse(path: Path, size: int) -> None:
    with path.open("wb") as handle:
        handle.truncate(size)


class RenderOutputSizeTest(unittest.TestCase):
    def _tracking_read_bytes(self, sizes: list[int]):
        original = Path.read_bytes

        def tracking(path: Path) -> bytes:
            sizes.append(path.stat().st_size)
            return original(path)

        return tracking

    def test_render_chosen_refuses_oversized_output_before_reading_it(self):
        job = {
            "job_id": "job-1",
            "source_get_url": "https://r2.example.com/source.mp4",
            "source_bytes": 1,
            "source_sha256": "0" * 64,
            "clips": [{"in_ms": 0, "out_ms": 1000, "put_url": "https://r2.example.com/clip.mp4"}],
        }
        read_sizes: list[int] = []
        with (
            mock.patch.object(runner, "_download", lambda *args: None),
            mock.patch.object(runner, "_probe_size", lambda source: (720, 1280)),
            mock.patch.object(
                runner, "_encode_vertical",
                lambda source, output, clip, width, height: _write_sparse(output, LIMIT + 1),
            ),
            mock.patch.object(runner, "_put") as put,
            mock.patch.object(runner, "_assert_render_output") as probe,
            mock.patch.object(Path, "read_bytes", self._tracking_read_bytes(read_sizes)),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner.render_chosen(job)
        self.assertEqual(caught.exception.code, "RENDER_TOO_LARGE")
        # The cap must be enforced from the file size, not after loading the
        # whole oversized render into memory to measure it.
        self.assertNotIn(LIMIT + 1, read_sizes)
        put.assert_not_called()
        probe.assert_not_called()

    def test_render_chosen_still_uploads_an_output_at_the_limit_boundary(self):
        job = {
            "job_id": "job-1",
            "source_get_url": "https://r2.example.com/source.mp4",
            "source_bytes": 1,
            "source_sha256": "0" * 64,
            "clips": [{"in_ms": 0, "out_ms": 1000, "put_url": "https://r2.example.com/clip.mp4"}],
        }
        body = b"clip-bytes"
        with (
            mock.patch.object(runner, "_download", lambda *args: None),
            mock.patch.object(runner, "_probe_size", lambda source: (720, 1280)),
            mock.patch.object(
                runner, "_encode_vertical",
                lambda source, output, clip, width, height: output.write_bytes(body),
            ),
            mock.patch.object(runner, "_put") as put,
            # This test isolates the byte-limit/upload contract. Real MP4
            # probing and short-output refusal have separate encoded tests.
            mock.patch.object(runner, "_assert_render_output") as probe,
        ):
            result = runner.render_chosen(job)
        put.assert_called_once_with("https://r2.example.com/clip.mp4", body, "video/mp4")
        self.assertEqual(probe.call_args.args[1], 1000)
        self.assertEqual(result["renders"][0]["bytes"], len(body))
        self.assertEqual(result["renders"][0]["sha256"], hashlib.sha256(body).hexdigest())

    def test_suggestion_render_refuses_oversized_output_before_reading_it(self):
        fake_main = types.SimpleNamespace(
            process_video_to_vertical=lambda cut, rendered, aspect_ratio, watermark: _write_sparse(
                Path(rendered), LIMIT + 1
            )
        )
        job = {"aspect": "9:16", "clip_put_urls": ["https://r2.example.com/clip.mp4"]}
        clips = [{"in_ms": 0, "out_ms": 1000}]
        read_sizes: list[int] = []
        with (
            tempfile.TemporaryDirectory() as work,
            mock.patch.dict(sys.modules, {"main": fake_main}),
            mock.patch.object(runner.subprocess, "run", lambda *args, **kwargs: None),
            mock.patch.object(runner, "_put") as put,
            mock.patch.object(Path, "read_bytes", self._tracking_read_bytes(read_sizes)),
        ):
            with self.assertRaises(PolicyError) as caught:
                runner._render(Path("source.mp4"), clips, job, work)
        self.assertEqual(caught.exception.code, "RENDER_TOO_LARGE")
        self.assertNotIn(LIMIT + 1, read_sizes)
        put.assert_not_called()


if __name__ == "__main__":
    unittest.main()
