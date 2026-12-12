import json
import math
import unittest
from copy import deepcopy

from spawn_clipper.policy import (
    MAX_CAPTION_TEXT,
    OPENSHORTS_COMMIT,
    PolicyError,
    parse_render_request,
    validate_captions,
    windows_from_transcript,
)
from spawn_clipper.runner import _ass, _captions_between, _transcript


def timed_words():
    return [
        {"from_ms": 300, "to_ms": 700, "text": "Hello"},
        {"from_ms": 760, "to_ms": 1200, "text": "world"},
        {"from_ms": 1300, "to_ms": 1700, "text": "from"},
        {"from_ms": 2400, "to_ms": 2900, "text": "SPAWN"},
    ]


def caption_rows():
    return [{"from_ms": 300, "to_ms": 2900, "text": "Hello world from SPAWN"}]


def render_request(**clip_overrides):
    clip = {
        "in_ms": 10_000, "out_ms": 14_000, "aspect": "9:16",
        "put_url": "https://account.r2.cloudflarestorage.com/bucket/clip",
        "captions": caption_rows(), "caption_words": timed_words(),
    }
    clip.update(clip_overrides)
    return {
        "job_id": "render_caption_test",
        "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source",
        "source_sha256": "ab" * 32, "source_bytes": 2048,
        "duration_ms": 30_000, "openshorts_commit": OPENSHORTS_COMMIT,
        "clips": [clip],
    }


def seconds(value):
    hours, minutes, seconds_ = value.split(":")
    return int(hours) * 3600 + int(minutes) * 60 + float(seconds_)


def events(document):
    result = []
    for line in document.splitlines():
        if line.startswith("Dialogue: "):
            fields = line.split(",", 9)
            result.append((seconds(fields[1]), seconds(fields[2]), fields[9]))
    return result


class TranscriptWordsTest(unittest.TestCase):
    def test_preserves_absolute_word_timestamps_without_retranscribing(self):
        raw = {"language": "en", "segments": [{
            "start": 10, "end": 12, "text": " Hello world",
            "words": [
                {"word": " Hello", "start": 10.125, "end": 10.625},
                {"word": " world", "start": 10.7, "end": 11.4},
            ],
        }]}
        normalized = _transcript(raw, 30_000)
        self.assertEqual(normalized["segments"][0].get("words"), [
            {"text": "Hello", "start_ms": 10_125, "end_ms": 10_625},
            {"text": "world", "start_ms": 10_700, "end_ms": 11_400},
        ])

    def test_bad_word_timing_does_not_create_partial_karaoke(self):
        base = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
            {"word": "Hello", "start": 0, "end": .5},
            {"word": "world", "start": .6, "end": 1.2},
        ]}]}
        for changes in ({"start": math.nan}, {"end": math.inf}, {"end": .4},
                        {"start": .4}, {"word": "x" * 65}, {"start": -1}, {"end": 3}):
            raw = deepcopy(base)
            raw["segments"][0]["words"][1].update(changes)
            with self.subTest(changes=changes):
                normalized = _transcript(raw, 2000)
                self.assertEqual(normalized["segments"][0]["text"], "Hello world")
                self.assertNotIn("words", normalized["segments"][0])

    def test_out_of_order_segments_are_sorted_chronologically(self):
        raw = {"segments": [
            {"start": 10, "end": 12, "text": "second"},
            {"start": 0, "end": 2, "text": "first"},
        ]}
        normalized = _transcript(raw, 30_000)
        self.assertEqual([s["text"] for s in normalized["segments"]], ["first", "second"])

    def test_non_finite_segment_is_omitted(self):
        for bad in (math.nan, math.inf, -math.inf):
            with self.subTest(bad=bad):
                self.assertEqual(_transcript({"segments": [{"start": bad, "end": 2, "text": "bad"}]}, 2000)["segments"], [])


class RenderAdmissionTest(unittest.TestCase):
    def test_rejects_sentence_captions_past_the_clip_bounds(self):
        for row in (
            {"from_ms": 300, "to_ms": 4001, "text": "Late"},
            {"from_ms": 4000, "to_ms": 4100, "text": "Late"},
        ):
            with self.subTest(row=row), self.assertRaises(PolicyError):
                parse_render_request(json.dumps(render_request(captions=[row])).encode())
        parse_render_request(
            json.dumps(
                render_request(captions=[{"from_ms": 300, "to_ms": 4000, "text": "On time"}])
            ).encode()
        )

    def test_valid_word_times_and_legacy_requests_remain_accepted(self):
        self.assertEqual(parse_render_request(json.dumps(render_request()).encode())["clips"][0]["caption_words"], timed_words())
        legacy = render_request()
        del legacy["clips"][0]["caption_words"]
        self.assertIn("captions", parse_render_request(json.dumps(legacy).encode())["clips"][0])

    def test_rejects_invalid_or_unbounded_word_metadata(self):
        for words in (
            [{"from_ms": -1, "to_ms": 100, "text": "bad"}],
            [{"from_ms": 100, "to_ms": 100, "text": "bad"}],
            [{"from_ms": True, "to_ms": 100, "text": "bad"}],
            [{"from_ms": 0, "to_ms": 4001, "text": "bad"}],
            [{"from_ms": 0, "to_ms": 100, "text": "x" * 65}],
            [{"from_ms": 0, "to_ms": 100, "text": "   "}],
            [{"from_ms": 100, "to_ms": 200, "text": "one"}, {"from_ms": 150, "to_ms": 250, "text": "two"}],
            [{"from_ms": i, "to_ms": i + 1, "text": "a"} for i in range(257)],
        ):
            with self.subTest(words=words[:2]):
                with self.assertRaises(PolicyError):
                    parse_render_request(json.dumps(render_request(caption_words=words)).encode())

    def test_rejects_control_and_bidi_characters_in_caption_text(self):
        for text in ("pay \u202eevil", "pay \x00evil", "pay \x7fevil", "pay \x85evil"):
            with self.subTest(text=text):
                rows = [{"from_ms": 300, "to_ms": 2900, "text": text}]
                with self.assertRaises(PolicyError):
                    parse_render_request(json.dumps(render_request(captions=rows)).encode())
                words = [{"from_ms": 300, "to_ms": 700, "text": text}]
                with self.assertRaises(PolicyError):
                    parse_render_request(json.dumps(render_request(caption_words=words)).encode())

    def test_rejects_malformed_crop_and_captions_at_admission(self):
        valid = render_request(crop={"x": 0.3, "y": 0, "width": 0.4, "height": 1})
        self.assertEqual(parse_render_request(json.dumps(valid).encode())["clips"][0]["crop"]["width"], 0.4)
        slack_valid = render_request(crop={"x": 0.3333334, "y": 0.3333334, "width": 0.6666667, "height": 0.6666667})
        self.assertAlmostEqual(parse_render_request(json.dumps(slack_valid).encode())["clips"][0]["crop"]["width"], 0.6666667)
        for bad_crop in (
            "bad",
            {"x": 0.3, "y": 0, "width": 0.4},
            {"x": "0.3", "y": 0, "width": 0.4, "height": 1},
            {"x": True, "y": 0, "width": 0.4, "height": 1},
            {"x": -0.1, "y": 0, "width": 0.4, "height": 1},
            {"x": 0.3, "y": 0, "width": 0, "height": 1},
            {"x": math.nan, "y": 0, "width": 0.4, "height": 1},
            {"x": 0.3, "y": 0, "width": math.inf, "height": 1},
            {"x": 0.9, "y": 0, "width": 0.2, "height": 1},
            {"x": 0, "y": 0.8, "width": 1, "height": 0.3},
            {"x": 1, "y": 0, "width": 0.5, "height": 1},
            {"x": 0.333334, "y": 0, "width": 0.666668, "height": 1},
            {"x": 10 ** 500, "y": 0, "width": 0.4, "height": 1},
        ):
            with self.subTest(crop=bad_crop):
                with self.assertRaises(PolicyError):
                    parse_render_request(json.dumps(render_request(crop=bad_crop)).encode())
        for bad_captions in (
            "not-a-list",
            ["not-a-dict"],
            [{}],
            [{"text": "hi"}],
            [{"from_ms": 0, "to_ms": 1000}],
            [{"from_ms": 0, "to_ms": 1000, "text": ""}],
            [{"from_ms": 0, "to_ms": 1000, "text": "   "}],
            [{"from_ms": 0, "to_ms": 1000, "text": "hi", "extra": 1}],
            [{"text": "hi", "from_ms": "bad", "to_ms": 1000}],
            [{"text": "hi", "from_ms": True, "to_ms": 1000}],
            [{"text": "hi", "from_ms": math.nan, "to_ms": 1000}],
            [{"text": "hi", "from_ms": -1, "to_ms": 1000}],
            [{"text": 123, "from_ms": 0, "to_ms": 1000}],
            [{"text": "hi", "from_ms": 5000, "to_ms": 1000}],
            [{"text": "hi", "from_ms": 1000, "to_ms": 1000}],
            [{"text": "x" * 241, "from_ms": 0, "to_ms": 1000}],
            [{"text": "\U0001F600" * 121, "from_ms": 0, "to_ms": 1000}],
        ):
            with self.subTest(captions=bad_captions):
                with self.assertRaises(PolicyError):
                    parse_render_request(json.dumps(render_request(captions=bad_captions)).encode())
        for text in ("x" * 240, "\U0001F600" * 120):
            accepted = parse_render_request(json.dumps(render_request(
                captions=[{"text": text, "from_ms": 0, "to_ms": 1000}])).encode())
            self.assertEqual(accepted["clips"][0]["captions"][0]["text"], text)

    def test_rejects_more_sentence_captions_than_the_renderer_emits(self):
        # The ASS generator emits at most 32 sentence captions (as do the
        # Creator schema and the edit manifest), so admitting 33-64 rows
        # silently dropped the tail instead of rejecting the request.
        rows = [{"from_ms": i * 100, "to_ms": i * 100 + 50, "text": f"caption {i}"}
                for i in range(33)]
        accepted = parse_render_request(json.dumps(render_request(captions=rows[:32])).encode())
        self.assertEqual(len(accepted["clips"][0]["captions"]), 32)
        with self.assertRaises(PolicyError):
            parse_render_request(json.dumps(render_request(captions=rows)).encode())

    def test_word_rich_render_has_a_separate_bounded_body_budget(self):
        payload = render_request()
        payload["clips"] *= 4
        payload["clips"] = [dict(clip, put_url=clip["put_url"] + str(index)) for index, clip in enumerate(payload["clips"])]
        for clip in payload["clips"]:
            clip["caption_words"] = [
                {"from_ms": i * 10, "to_ms": i * 10 + 10, "text": "caption" * 8}
                for i in range(256)
            ]
        encoded = json.dumps(payload, ensure_ascii=False).encode()
        self.assertGreater(len(encoded), 65_536)
        self.assertEqual(len(parse_render_request(encoded)["clips"]), 4)
        with self.assertRaises(PolicyError):
            parse_render_request(encoded + b" " * 262_144)


class KaraokeAssTest(unittest.TestCase):
    def test_only_spoken_word_is_green_and_silence_is_not_highlighted(self):
        document = _ass(caption_rows(), timed_words(), duration_ms=4000)
        dialogue = events(document)
        green = r"{\c&HA9FF4C&}"
        at = lambda t: [text for start, end, text in dialogue if start <= t < end]
        self.assertEqual(at(.2), [])
        self.assertIn(green + "HELLO", "".join(at(.5)))
        self.assertIn(green + "WORLD", "".join(at(.9)))
        self.assertNotIn(green, "".join(at(.72)))
        self.assertEqual(at(2), [])
        self.assertIn(green + "SPAWN", "".join(at(2.5)))
        self.assertEqual(at(3.2), [])
        self.assertTrue(all(0 <= start < end <= 4 for start, end, _ in dialogue))

    def test_uses_bold_outlined_middle_placement_and_group_entrance(self):
        document = _ass(caption_rows(), timed_words(), duration_ms=4000)
        self.assertIn("DejaVu Sans", document)
        self.assertIn(r"\pos(360,720)", document)
        self.assertIn(r"\t(", document)
        self.assertNotIn("HELLO WORLD FROM SPAWN", document)

    def test_edited_text_keeps_caption_and_drops_stale_highlights(self):
        edited = [{"from_ms": 0, "to_ms": 2000, "text": "The approved correction"}]
        document = _ass(edited, timed_words(), duration_ms=4000)
        self.assertIn("The approved correction", document)
        self.assertNotIn(r"{\c&HA9FF4C&}", document)

    def test_joining_words_is_a_text_edit_that_invalidates_timing(self):
        words = [{"from_ms": 0, "to_ms": 400, "text": "now"}, {"from_ms": 400, "to_ms": 800, "text": "here"}]
        document = _ass([{"from_ms": 0, "to_ms": 800, "text": "nowhere"}], words)
        self.assertIn("nowhere", document)
        self.assertNotIn(r"{\c&HA9FF4C&}", document)

    def test_literal_text_cannot_inject_ass_commands(self):
        text = r"{\p1}unsafe\N\htext"
        document = _ass([{"from_ms": 0, "to_ms": 1000, "text": text}])
        for command in (r"\p1", r"\N", r"\h"):
            self.assertNotIn(command, document)

    def test_empty_captions_stay_empty(self):
        self.assertEqual(events(_ass([])), [])


def _word_timed_segment(start_ms=0, end_ms=90_000, words=None):
    words = words if words is not None else [
        {"start_ms": start, "end_ms": start + 10_000, "text": text}
        for start, text in zip(
            range(0, 90_000, 10_000),
            ("alpha", "bravo", "charlie", "delta", "echo",
             "foxtrot", "golf", "hotel", "india"),
        )
    ]
    return {
        "start_ms": start_ms,
        "end_ms": end_ms,
        "text": " ".join(word["text"] for word in words),
        "words": words,
    }


class RunnerFinalCaptionsTest(unittest.TestCase):
    """The runner's FINAL captions, not just the window bounds.

    windows_from_transcript keeps the clip ranges for one 90s segment,
    but run_job() then rebuilds each clip's captions from the original
    segment via _captions_between. Before this fix both clips carried the
    segment's full opening and closing text, each labeled with that
    clip's timestamps, so the retained tail displayed speech from the
    opening. A boundary-crossing caption keeps only the words verified
    inside the clip, and is omitted when the segment has no word timing.
    """

    def _final_clips(self, segments, duration_ms=120_000, max_clips=4):
        # Exactly the composition run_job() performs: windows first, then
        # _captions_between overwrites each clip's captions.
        clips = windows_from_transcript(segments, duration_ms, max_clips)
        for clip in clips:
            clip["captions"] = _captions_between(
                {"segments": segments}, clip["in_ms"], clip["out_ms"]
            )
        return clips

    def test_long_segment_without_word_timing_has_no_captions(self):
        clips = self._final_clips(
            [{"start_ms": 0, "end_ms": 90_000,
              "text": "Opening words here and closing words there"}]
        )
        # The clip ranges are kept: the tail is still suggested.
        self.assertEqual(
            [(clip["in_ms"], clip["out_ms"]) for clip in clips],
            [(0, 60_000), (60_000, 90_000)],
        )
        # But neither clip may display the full text: its timing across
        # the 60s boundary is unknown.
        self.assertEqual([clip["captions"] for clip in clips], [[], []])

    def test_long_segment_with_word_timing_keeps_only_in_clip_words(self):
        clips = self._final_clips([_word_timed_segment()])
        self.assertEqual(
            [(clip["in_ms"], clip["out_ms"]) for clip in clips],
            [(0, 60_000), (60_000, 90_000)],
        )
        self.assertEqual(clips[0]["captions"], [{
            "start_ms": 0, "end_ms": 60_000,
            "text": "alpha bravo charlie delta echo foxtrot",
        }])
        self.assertEqual(clips[1]["captions"], [{
            "start_ms": 60_000, "end_ms": 90_000,
            "text": "golf hotel india",
        }])

    def test_word_straddling_the_boundary_belongs_to_neither_clip(self):
        words = [
            {"start_ms": 0, "end_ms": 10_000, "text": "alpha"},
            {"start_ms": 10_000, "end_ms": 20_000, "text": "bravo"},
            {"start_ms": 20_000, "end_ms": 30_000, "text": "charlie"},
            {"start_ms": 30_000, "end_ms": 40_000, "text": "delta"},
            {"start_ms": 40_000, "end_ms": 50_000, "text": "echo"},
            # Spoken across the 60s cut: neither clip can claim it whole.
            {"start_ms": 55_000, "end_ms": 65_000, "text": "foxtrot"},
            {"start_ms": 65_000, "end_ms": 75_000, "text": "golf"},
            {"start_ms": 75_000, "end_ms": 85_000, "text": "hotel"},
            {"start_ms": 85_000, "end_ms": 90_000, "text": "india"},
        ]
        clips = self._final_clips([_word_timed_segment(words=words)])
        self.assertEqual(clips[0]["captions"], [{
            "start_ms": 0, "end_ms": 50_000,
            "text": "alpha bravo charlie delta echo",
        }])
        self.assertEqual(clips[1]["captions"], [{
            "start_ms": 65_000, "end_ms": 90_000,
            "text": "golf hotel india",
        }])

    def test_malformed_word_timing_omits_the_caption_instead_of_crashing(self):
        broken = _word_timed_segment()
        broken["words"] = [{"start_ms": "soon", "end_ms": 10_000, "text": "alpha"}]
        clips = self._final_clips([broken])
        self.assertEqual([clip["captions"] for clip in clips], [[], []])
        unlisted = _word_timed_segment()
        unlisted["words"] = "not a list"
        clips = self._final_clips([unlisted])
        self.assertEqual([clip["captions"] for clip in clips], [[], []])
        for words in ([{"end_ms": 10_000, "text": "alpha"}],
                      [{"start_ms": 0, "text": "alpha"}]):
            missing = _word_timed_segment()
            missing["words"] = words
            clips = self._final_clips([missing])
            self.assertEqual([clip["captions"] for clip in clips], [[], []])

    def test_segments_fully_inside_a_clip_keep_their_caption(self):
        clips = self._final_clips([
            {"start_ms": 0, "end_ms": 30_000, "text": "First half"},
            {"start_ms": 65_000, "end_ms": 90_000, "text": "Second half"},
        ])
        self.assertEqual(
            [(clip["in_ms"], clip["out_ms"]) for clip in clips],
            [(0, 30_000), (65_000, 90_000)],
        )
        self.assertEqual(clips[0]["captions"], [{
            "start_ms": 0, "end_ms": 30_000, "text": "First half",
        }])
        self.assertEqual(clips[1]["captions"], [{
            "start_ms": 65_000, "end_ms": 90_000, "text": "Second half",
        }])


class SuggestionCaptionCapTest(unittest.TestCase):
    """Suggestion captions must fit the render admission cap.

    validate_captions and the edit manifest cap caption text at
    MAX_CAPTION_TEXT (240) UTF-16 units. _captions_between emitted a whole
    transcript segment (up to 500 code points) uncapped, and _window
    truncated to 240 code points, so astral text overflowed in units:
    a suggestion could carry captions its own render request rejects.
    """

    def _units(self, text):
        return len(text.encode("utf-16-le")) // 2

    def _assert_admissible(self, captions, clip_start, clip_end):
        rows = [
            {
                "from_ms": caption["start_ms"] - clip_start,
                "to_ms": caption["end_ms"] - clip_start,
                "text": caption["text"],
            }
            for caption in captions
        ]
        # Raises PolicyError if any row exceeds the admission cap.
        validate_captions(rows, clip_end - clip_start)
        for caption in captions:
            self.assertLessEqual(self._units(caption["text"]), MAX_CAPTION_TEXT)

    def test_long_segment_inside_a_clip_is_capped(self):
        for text, expected in (
            ("x" * 500, "x" * 240),
            ("\U0001F600" * 200, "\U0001F600" * 120),
        ):
            with self.subTest(text=text[:1]):
                captions = _captions_between(
                    {"segments": [{"start_ms": 0, "end_ms": 5_000, "text": text}]},
                    0,
                    5_000,
                )
                self.assertEqual([caption["text"] for caption in captions], [expected])
                self._assert_admissible(captions, 0, 5_000)

    def test_word_timed_straddling_segment_is_capped_in_units(self):
        words = [
            {"start_ms": i * 100, "end_ms": i * 100 + 50, "text": "\U0001F600" * 10}
            for i in range(100)
        ]
        segment = {"start_ms": 0, "end_ms": 90_000, "text": "long", "words": words}
        captions = _captions_between({"segments": [segment]}, 0, 60_000)
        self.assertEqual(len(captions), 1)
        # 11 words (230 units) + a space + 4 emoji = 239 units; the next
        # emoji would cross 240, so truncation stops before it instead of
        # splitting its surrogate pair.
        self.assertEqual(self._units(captions[0]["text"]), 239)
        self._assert_admissible(captions, 0, 60_000)

    def test_truncation_never_splits_a_surrogate_pair(self):
        text = "x" * 239 + "\U0001F600" + "y" * 100
        captions = _captions_between(
            {"segments": [{"start_ms": 0, "end_ms": 5_000, "text": text}]}, 0, 5_000
        )
        self.assertEqual(captions[0]["text"], "x" * 239)
        self._assert_admissible(captions, 0, 5_000)

    def test_window_caption_is_capped_in_units_not_code_points(self):
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 20_000, "text": "\U0001F600" * 200}],
            30_000,
            1,
        )
        self.assertEqual(len(clips), 1)
        self.assertEqual(clips[0]["captions"][0]["text"], "\U0001F600" * 120)
        self._assert_admissible(clips[0]["captions"], clips[0]["in_ms"], clips[0]["out_ms"])

    def test_short_captions_are_unchanged(self):
        captions = _captions_between(
            {"segments": [{"start_ms": 0, "end_ms": 5_000, "text": "Hello world"}]},
            0,
            5_000,
        )
        self.assertEqual(captions[0]["text"], "Hello world")


if __name__ == "__main__":
    unittest.main()
