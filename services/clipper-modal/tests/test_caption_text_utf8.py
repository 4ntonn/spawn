"""Caption text the renderer cannot write is refused at render admission."""

import json
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.policy import OPENSHORTS_COMMIT, PolicyError, parse_render_request
from spawn_clipper.runner import _ass

PUT = "https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=abc"


def render(**clip_overrides):
    clip = {"put_url": PUT, "in_ms": 0, "out_ms": 5_000, "aspect": "9:16"}
    clip.update(clip_overrides)
    return json.dumps({
        "job_id": "render_utf8",
        "source_get_url": PUT,
        "source_sha256": "ab" * 32,
        "source_bytes": 2048,
        "duration_ms": 30_000,
        "openshorts_commit": OPENSHORTS_COMMIT,
        "clips": [clip],
    }).encode()


class CaptionTextUtf8(unittest.TestCase):
    def test_lone_surrogate_caption_word_is_rejected(self):
        # json.dumps writes "\ud800" as an ASCII escape, so the body itself is valid UTF-8.
        for text in ("\ud800", "hi\udfff"):
            words = [{"from_ms": 0, "to_ms": 400, "text": "ok"}, {"from_ms": 400, "to_ms": 900, "text": text}]
            with self.subTest(text=ascii(text)):
                with self.assertRaises(PolicyError) as caught:
                    parse_render_request(render(caption_words=words))
                self.assertEqual(caught.exception.code, "REQUEST_INVALID")

    def test_lone_surrogate_sentence_caption_is_rejected(self):
        captions = [{"from_ms": 0, "to_ms": 1_000, "text": "hello \ud83d world"}]
        with self.assertRaises(PolicyError) as caught:
            parse_render_request(render(captions=captions))
        self.assertEqual(caught.exception.code, "REQUEST_INVALID")

    def test_admitted_caption_text_can_be_written_as_utf8(self):
        # A complete surrogate pair is one emoji and stays accepted.
        captions = [{"from_ms": 0, "to_ms": 1_000, "text": "hello \U0001F600"}]
        clip = parse_render_request(render(captions=captions))["clips"][0]
        with tempfile.TemporaryDirectory() as work:
            path = Path(work) / "clip.ass"
            path.write_text(_ass(clip["captions"], None, duration_ms=5_000), encoding="utf-8")
            self.assertIn("hello \U0001F600", path.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
