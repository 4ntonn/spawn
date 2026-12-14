import math
import unittest

from spawn_clipper import runner


class RunnerInputValidationTest(unittest.TestCase):
    def test_transcript_handles_non_dict_payload_non_list_segments_and_bool_times(self):
        self.assertEqual(runner._transcript(["not-a-dict"], 10_000), {"language": "unknown", "segments": []})
        self.assertEqual(runner._transcript({"segments": {"bad": 1}, "language": "en"}, 10_000), {"language": "en", "segments": []})
        result = runner._transcript(
            {
                "language": "en",
                "segments": [
                    {"start": False, "end": True, "text": "bool timestamps"},
                    {
                        "start": 1.0,
                        "end": 3.0,
                        "text": "valid segment",
                        "words": [
                            {"word": "valid", "start": True, "end": 2.0},
                            {"word": "segment", "start": 2.0, "end": 3.0},
                        ],
                    },
                ],
            },
            10_000,
        )
        self.assertEqual(len(result["segments"]), 1)
        self.assertEqual(result["segments"][0]["text"], "valid segment")
        self.assertNotIn("words", result["segments"][0])

    def test_from_shorts_skips_non_dict_nonfinite_and_bool_timestamps(self):
        job = {"duration_ms": 30_000, "max_clips": 5, "aspect": "9:16"}
        transcript = {"language": "en", "segments": []}
        clips = runner._from_shorts(
            [
                "not-a-dict",
                None,
                {"start": float("inf"), "end": 5.0, "title": "inf start"},
                {"start": 1.0, "end": float("nan"), "title": "nan end"},
                {"start": False, "end": True, "title": "bool clip"},
                {"start": 2.0, "end": 8.0, "title": "good clip"},
            ],
            transcript,
            job,
            {"width": 1920, "height": 1080},
        )
        self.assertEqual(len(clips), 1)
        self.assertEqual(clips[0]["in_ms"], 2000)
        self.assertEqual(clips[0]["out_ms"], 8000)
        self.assertEqual(clips[0]["title"], "good clip")

    def test_from_shorts_enforces_bounded_scan_window(self):
        transcript = {"language": "en", "segments": []}
        frame = {"width": 1920, "height": 1080}
        valid = {"start": 2.0, "end": 8.0, "title": "after malformed"}

        # Valid entries following malformed entries inside the scan window are still returned.
        within = ["bad"] * 7 + [valid]
        clips = runner._from_shorts(within, transcript, {"duration_ms": 30_000, "max_clips": 1, "aspect": "9:16"}, frame)
        self.assertEqual([c["title"] for c in clips], ["after malformed"])

        # Entries past min(MAX_SHORTS_SCAN, max_clips * 8) are not scanned.
        past_scaled_window = ["bad"] * 8 + [valid]
        clips_past = runner._from_shorts(
            past_scaled_window, transcript, {"duration_ms": 30_000, "max_clips": 1, "aspect": "9:16"}, frame
        )
        self.assertEqual(clips_past, [])

        # Hard ceiling MAX_SHORTS_SCAN caps work even when max_clips is large.
        past_hard_cap = ["bad"] * runner.MAX_SHORTS_SCAN + [valid]
        clips_capped = runner._from_shorts(
            past_hard_cap, transcript, {"duration_ms": 30_000, "max_clips": 100, "aspect": "9:16"}, frame
        )
        self.assertEqual(clips_capped, [])

    def test_from_shorts_skips_subsecond_clips(self):
        job = {"duration_ms": 30_000, "max_clips": 5, "aspect": "9:16"}
        transcript = {"language": "en", "segments": []}
        clips = runner._from_shorts(
            [
                {"start": 2.0, "end": 2.5, "title": "half second"},
                {"start": 29.8, "end": 30.5, "title": "clamped tail"},
                {"start": 4.0, "end": 5.0, "title": "exactly one second"},
            ],
            transcript,
            job,
            {"width": 1920, "height": 1080},
        )
        self.assertEqual([clip["title"] for clip in clips], ["exactly one second"])

    def test_from_shorts_skips_duplicate_suggestions(self):
        job = {"duration_ms": 120_000, "max_clips": 3, "aspect": "9:16"}
        transcript = {"language": "en", "segments": []}
        frame = {"width": 1920, "height": 1080}
        clips = runner._from_shorts(
            [
                {"start": 2.0, "end": 8.0, "title": "first"},
                {"start": 2.0, "end": 8.0, "title": "exact repeat"},
                # A different raw end that clamps to the same 60s clip.
                {"start": 10.0, "end": 90.0, "title": "long"},
                {"start": 10.0, "end": 75.0, "title": "clamped repeat"},
                {"start": 80.0, "end": 86.0, "title": "distinct"},
            ],
            transcript,
            job,
            frame,
        )
        self.assertEqual([clip["title"] for clip in clips], ["first", "long", "distinct"])

    def test_from_shorts_title_falls_back_to_hook_when_not_visible_text(self):
        job = {"duration_ms": 30_000, "max_clips": 5, "aspect": "9:16"}
        transcript = {"language": "en", "segments": []}
        frame = {"width": 1920, "height": 1080}
        clips = runner._from_shorts(
            [
                {"start": 0.0, "end": 4.0, "title": "   ", "hook": "hook wins"},
                {"start": 5.0, "end": 9.0, "title": "\u200b\u2060", "hook": "blank title"},
                {"start": 10.0, "end": 14.0, "title": {"x": 1}, "hook": "not a string"},
                {"start": 15.0, "end": 19.0, "title": True},
                {"start": 20.0, "end": 24.0, "title": "  padded title  ", "hook": "unused"},
            ],
            transcript,
            job,
            frame,
        )
        self.assertEqual(
            [clip["title"] for clip in clips],
            ["hook wins", "blank title", "not a string", None, "padded title"],
        )

    def test_ass_skips_non_dict_bool_and_nonfinite_captions(self):
        ass = runner._ass(
            [
                "not-a-dict",
                {"text": "nan start", "from_ms": math.nan, "to_ms": 1000},
                {"text": "inf end", "from_ms": 0, "to_ms": math.inf},
                {"text": "bool timing", "from_ms": False, "to_ms": True},
                {"text": "valid line", "from_ms": 500, "to_ms": 1500},
            ],
            duration_ms=5000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("valid line", dialogues[0])

    def test_ass_non_dict_caption_with_word_timing_falls_back_instead_of_crashing(self):
        # _ass skips non-dict rows on the sentence path, but the karaoke
        # match read caption.get("text") on every row first, so valid
        # word timing turned a skipped row into an AttributeError.
        ass = runner._ass(
            [
                "not-a-dict",
                {"text": "valid line", "from_ms": 500, "to_ms": 1500},
            ],
            [
                {"text": "valid", "from_ms": 500, "to_ms": 1000},
                {"text": "line", "from_ms": 1000, "to_ms": 1500},
            ],
            duration_ms=5000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("valid line", dialogues[0])
        self.assertIn(",Default,", dialogues[0])

    def test_ass_time_rounds_to_nearest_centisecond(self):
        self.assertEqual(runner._ass_time(9), "0:00:00.01")
        self.assertEqual(runner._ass_time(1005), "0:00:01.01")
        self.assertEqual(runner._ass_time(59_995), "0:01:00.00")
        # Rounding endpoints independently must not collapse a
        # positive-duration caption to a zero-length Dialogue event.
        for from_ms, to_ms, expected in [
            (0, 9, "Dialogue: 0,0:00:00.00,0:00:00.01,Default"),
            (1, 4, "Dialogue: 0,0:00:00.00,0:00:00.01,Default"),
            (6, 14, "Dialogue: 0,0:00:00.01,0:00:00.02,Default"),
        ]:
            with self.subTest(from_ms=from_ms, to_ms=to_ms):
                ass = runner._ass(
                    [{"text": "brief", "from_ms": from_ms, "to_ms": to_ms}],
                    duration_ms=5000,
                )
                dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
                self.assertEqual(len(dialogues), 1)
                self.assertIn(expected, dialogues[0])
        # A caption beginning in the final 5 ms of the clip must stay
        # inside the clip boundary, not round to 1.00-1.01 in a 1 s clip.
        ass = runner._ass(
            [{"text": "tail", "from_ms": 996, "to_ms": 1000}],
            duration_ms=1000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("Dialogue: 0,0:00:00.99,0:00:01.00,Default", dialogues[0])
        # The karaoke (word-timed) path must apply the same logic: a word
        # in the final milliseconds was dropped entirely because both
        # endpoints rounded to 1.00, emitting no Dialogue event at all.
        ass = runner._ass(
            [{"text": "tail", "from_ms": 996, "to_ms": 1000}],
            [{"text": "tail", "from_ms": 996, "to_ms": 1000}],
            duration_ms=1000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("Dialogue: 0,0:00:00.99,0:00:01.00,Karaoke", dialogues[0])
        # Adjacent words around a centisecond boundary must not overlap:
        # 987-996 ms and 996-1000 ms both formatted as 0.99-1.00 when
        # resolved independently. Both events stay, split at 0.99.
        ass = runner._ass(
            [{"text": "one two", "from_ms": 987, "to_ms": 1000}],
            [
                {"text": "one", "from_ms": 987, "to_ms": 996},
                {"text": "two", "from_ms": 996, "to_ms": 1000},
            ],
            duration_ms=1000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 2)
        self.assertIn("Dialogue: 0,0:00:00.98,0:00:00.99,Karaoke", dialogues[0])
        self.assertIn("Dialogue: 0,0:00:00.99,0:00:01.00,Karaoke", dialogues[1])
        self.assertEqual(dialogues[0].split(",")[2], dialogues[1].split(",")[1])
        # Same for adjacent sentence captions without word timing.
        ass = runner._ass(
            [
                {"text": "one", "from_ms": 987, "to_ms": 996},
                {"text": "two", "from_ms": 996, "to_ms": 1000},
            ],
            duration_ms=1000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 2)
        self.assertIn("Dialogue: 0,0:00:00.98,0:00:00.99,Default", dialogues[0])
        self.assertIn("Dialogue: 0,0:00:00.99,0:00:01.00,Default", dialogues[1])
        self.assertEqual(dialogues[0].split(",")[2], dialogues[1].split(",")[1])
        # A dense cluster of sub-centisecond words must coalesce within
        # its local window instead of repacking into the next cue: 30
        # one-millisecond words at 1000-1030 ms pushed the following
        # normal cue from 1.04 s to 1.30 s.
        words = [
            {"text": f"w{index}", "from_ms": 1000 + index, "to_ms": 1001 + index}
            for index in range(30)
        ] + [{"text": "normal", "from_ms": 1040, "to_ms": 1540}]
        ass = runner._ass(
            [{"text": " ".join(word["text"] for word in words), "from_ms": 1000, "to_ms": 1540}],
            words,
            duration_ms=2000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(
            [(line.split(",")[1], line.split(",")[2]) for line in dialogues],
            [
                ("0:00:01.00", "0:00:01.01"),
                ("0:00:01.01", "0:00:01.02"),
                ("0:00:01.02", "0:00:01.03"),
                ("0:00:01.04", "0:00:01.54"),
            ],
        )
        # Dense sentence captions are not coalesced, since merging them
        # would drop caption text; the normal cue stays anchored.
        ass = runner._ass(
            [
                {"text": f"w{index}", "from_ms": 1000 + index, "to_ms": 1001 + index}
                for index in range(30)
            ]
            + [{"text": "normal", "from_ms": 1040, "to_ms": 1540}],
            duration_ms=2000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 31)
        self.assertIn("Dialogue: 0,0:00:01.04,0:00:01.54,Default", dialogues[-1])
        # Long words separated by a short word can still overlap at a
        # non-centisecond clip tail: 1985-2005 and 2008-2018 ms in a
        # 2018 ms clip both reached 2.01 s, emitting 1.99-2.01 and
        # 2.00-2.01. Neither long word is anchored then; the tail
        # coalesces/shrinks to disjoint intervals ending at 2.01 s.
        words = [
            {"text": "one", "from_ms": 1965, "to_ms": 1985},
            {"text": "two", "from_ms": 1985, "to_ms": 2005},
            {"text": "three", "from_ms": 2005, "to_ms": 2008},
            {"text": "four", "from_ms": 2008, "to_ms": 2018},
        ]
        ass = runner._ass(
            [{"text": "one two three four", "from_ms": 1965, "to_ms": 2018}],
            words,
            duration_ms=2018,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(
            [(line.split(",")[1], line.split(",")[2]) for line in dialogues],
            [
                ("0:00:01.97", "0:00:01.99"),
                ("0:00:01.99", "0:00:02.00"),
                ("0:00:02.00", "0:00:02.01"),
            ],
        )

    def test_huge_integer_timestamps_do_not_raise_overflow_error(self):
        huge = 10**400
        transcript = runner._transcript(
            {
                "language": "en",
                "segments": [
                    {"start": huge, "end": 2.0, "text": "huge segment"},
                    {
                        "start": 1.0,
                        "end": 3.0,
                        "text": "valid segment",
                        "words": [{"word": "huge", "start": huge, "end": 2.0}],
                    },
                ],
            },
            10_000,
        )
        self.assertEqual(len(transcript["segments"]), 1)
        self.assertNotIn("words", transcript["segments"][0])

        clips = runner._from_shorts(
            [{"start": huge, "end": 2.0, "title": "huge"}, {"start": 1.0, "end": 4.0, "title": "ok"}],
            {"language": "en", "segments": []},
            {"duration_ms": 10_000, "max_clips": 2, "aspect": "9:16"},
            {"width": 1920, "height": 1080},
        )
        self.assertEqual([clip["title"] for clip in clips], ["ok"])

        ass = runner._ass(
            [
                {"text": "huge start", "from_ms": huge, "to_ms": 1000},
                {"text": "huge end", "from_ms": 0, "to_ms": huge},
                {"text": "valid line", "from_ms": 500, "to_ms": 1500},
            ],
            duration_ms=5000,
        )
        dialogues = [line for line in ass.splitlines() if line.startswith("Dialogue:")]
        self.assertEqual(len(dialogues), 1)
        self.assertIn("valid line", dialogues[0])


if __name__ == "__main__":
    unittest.main()
