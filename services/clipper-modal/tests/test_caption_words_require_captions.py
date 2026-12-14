"""Word timing without sentence captions must not vanish at render.

The karaoke path only renders caption_words whose text matches the
sentence captions (runner._words_match_captions); with captions missing,
null, or empty there is no sentence fallback either, so an admitted
request burned no captions at all and the reviewed words were silently
dropped. Admission refuses that shape instead, like the other
silently-dropped caption rows it already rejects. Edited sentence text
with stale word timing stays admitted: the sentence caption renders and
the stale highlights are dropped, as before.
"""

import json
import unittest

from spawn_clipper.policy import OPENSHORTS_COMMIT, PolicyError, parse_render_request

WORDS = [
    {"from_ms": 300, "to_ms": 700, "text": "Hello"},
    {"from_ms": 760, "to_ms": 1200, "text": "world"},
]
CAPTIONS = [{"from_ms": 300, "to_ms": 1200, "text": "Hello world"}]


def render(**clip_overrides):
    clip = {
        "in_ms": 10_000, "out_ms": 14_000, "aspect": "9:16",
        "put_url": "https://account.r2.cloudflarestorage.com/bucket/clip",
    }
    clip.update(clip_overrides)
    return json.dumps({
        "job_id": "render_words_test",
        "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source",
        "source_sha256": "ab" * 32, "source_bytes": 2048,
        "duration_ms": 30_000, "openshorts_commit": OPENSHORTS_COMMIT,
        "clips": [clip],
    }).encode()


class CaptionWordsRequireCaptionsTest(unittest.TestCase):
    def test_words_without_captions_are_refused(self):
        for overrides in (
            {"caption_words": WORDS},
            {"caption_words": WORDS, "captions": None},
            {"caption_words": WORDS, "captions": []},
        ):
            with self.subTest(overrides=overrides):
                with self.assertRaises(PolicyError) as caught:
                    parse_render_request(render(**overrides))
                self.assertEqual(caught.exception.code, "REQUEST_INVALID")

    def test_words_with_captions_and_bare_clips_stay_accepted(self):
        parsed = parse_render_request(render(captions=CAPTIONS, caption_words=WORDS))
        self.assertEqual(parsed["clips"][0]["caption_words"], WORDS)
        # Edited sentence text: stale highlights drop, sentence renders.
        edited = [{"from_ms": 300, "to_ms": 1200, "text": "The approved correction"}]
        parse_render_request(render(captions=edited, caption_words=WORDS))
        # No captions and no words is a plain clip, still fine.
        parse_render_request(render())
        parse_render_request(render(captions=[]))


if __name__ == "__main__":
    unittest.main()
