import hashlib
import json
import unittest
from pathlib import Path

from spawn_clipper.edit_plan import read_edit_manifest
from spawn_clipper.policy import PolicyError, validate_captions
from spawn_clipper.runner import _captions_between


def _manifest_with_captions(captions):
    fixture = json.loads(
        (Path(__file__).parent / "fixtures" / "clip-edit-v2.json").read_text())
    plan = json.loads(fixture["canonical_json"])
    plan["captions"] = captions
    del plan["caption_words"]
    encoded = json.dumps(plan, separators=(",", ":"), sort_keys=True,
                         ensure_ascii=False)
    return {
        "version": "spawn.clip-edit.v2",
        "canonical_json": encoded,
        "sha256": hashlib.sha256(encoded.encode()).hexdigest(),
    }


OVERLAPPING = [
    {"from_ms": 0, "to_ms": 2000, "text": "First"},
    {"from_ms": 1000, "to_ms": 3000, "text": "Overlapping"},
]
ADJACENT = [
    {"from_ms": 0, "to_ms": 1000, "text": "First"},
    {"from_ms": 1000, "to_ms": 2000, "text": "Second"},
]
OUT_OF_ORDER = [
    {"from_ms": 2000, "to_ms": 3000, "text": "Later"},
    {"from_ms": 0, "to_ms": 1000, "text": "Earlier"},
]


class CaptionOverlapAdmissionTest(unittest.TestCase):
    def test_legacy_admission_refuses_overlapping_captions(self):
        with self.assertRaisesRegex(PolicyError, "REQUEST_INVALID"):
            validate_captions(OVERLAPPING, 3000)

    def test_legacy_admission_allows_adjacent_and_out_of_order(self):
        validate_captions(ADJACENT, 3000)
        validate_captions(OUT_OF_ORDER, 3000)

    def test_edit_manifest_refuses_overlapping_captions(self):
        with self.assertRaisesRegex(PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
            read_edit_manifest(_manifest_with_captions(OVERLAPPING))

    def test_edit_manifest_allows_adjacent_and_out_of_order(self):
        self.assertEqual(
            read_edit_manifest(_manifest_with_captions(ADJACENT))["captions"],
            ADJACENT)
        self.assertEqual(
            read_edit_manifest(_manifest_with_captions(OUT_OF_ORDER))["captions"],
            OUT_OF_ORDER)


    def test_suggested_overlapping_voices_round_trip_through_admission(self):
        # Two synthetic voices spanning 0-2 s and 1-3 s in one 3 s clip:
        # the suggestion must not carry overlapping rows its own render
        # admission refuses, and neither voice may be lost.
        transcript = {"segments": [
            {"start_ms": 0, "end_ms": 2000, "text": "First voice"},
            {"start_ms": 1000, "end_ms": 3000, "text": "Second voice"},
        ]}
        captions = _captions_between(transcript, 0, 3000)
        rows = [{"from_ms": caption["start_ms"], "to_ms": caption["end_ms"],
                 "text": caption["text"]} for caption in captions]
        validate_captions(rows, 3000)
        self.assertEqual(rows, [{"from_ms": 0, "to_ms": 3000,
                                 "text": "First voice Second voice"}])

    def test_suggested_long_overlapping_voices_keep_both_texts_whole(self):
        # Joined text would exceed the 240-unit admission cap, so the
        # union interval is partitioned instead of truncating either
        # voice's transcript.
        transcript = {"segments": [
            {"start_ms": 0, "end_ms": 2000, "text": "a" * 200},
            {"start_ms": 1000, "end_ms": 3000, "text": "b" * 200},
        ]}
        captions = _captions_between(transcript, 0, 3000)
        rows = [{"from_ms": caption["start_ms"], "to_ms": caption["end_ms"],
                 "text": caption["text"]} for caption in captions]
        validate_captions(rows, 3000)
        self.assertEqual(rows, [
            {"from_ms": 0, "to_ms": 1500, "text": "a" * 200},
            {"from_ms": 1500, "to_ms": 3000, "text": "b" * 200},
        ])

    def test_caption_cap_counts_rows_after_overlap_merge(self):
        # The 32-row admission cap applies to the serialized track, so
        # two overlapping voices that merge into one row must not spend
        # two cap slots: 33 raw segments here serialize to exactly 32
        # rows, and the last segment's text must survive.
        segments = [
            {"start_ms": 0, "end_ms": 1000, "text": "yes"},
            {"start_ms": 500, "end_ms": 1500, "text": "right"},
        ]
        for index in range(31):
            start = 1500 + index * 440
            segments.append({"start_ms": start, "end_ms": start + 440,
                             "text": f"line {index}"})
        captions = _captions_between({"segments": segments}, 0, 15140)
        rows = [{"from_ms": caption["start_ms"], "to_ms": caption["end_ms"],
                 "text": caption["text"]} for caption in captions]
        validate_captions(rows, 15140)
        self.assertEqual(len(rows), 32)
        self.assertEqual(rows[0], {"from_ms": 0, "to_ms": 1500,
                                   "text": "yes right"})
        self.assertEqual(rows[-1]["text"], "line 30")


if __name__ == "__main__":
    unittest.main()
