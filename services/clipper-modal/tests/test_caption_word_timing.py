import copy
import hashlib
import json
import unittest
from pathlib import Path

from spawn_clipper.edit_plan import read_edit_manifest
from spawn_clipper.policy import PolicyError


def fixture_plan():
    manifest = json.loads(
        (Path(__file__).parent / "fixtures" / "clip-edit-v2.json").read_text()
    )
    return read_edit_manifest(manifest)


def envelope(plan):
    encoded = json.dumps(plan, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return {
        "version": "spawn.clip-edit.v2",
        "canonical_json": encoded,
        "sha256": hashlib.sha256(encoded.encode()).hexdigest(),
    }


class CaptionWordTimingTest(unittest.TestCase):
    def test_words_inside_their_caption_are_accepted(self):
        plan = fixture_plan()
        self.assertEqual(read_edit_manifest(envelope(plan)), plan)

    def test_words_split_across_two_captions_are_accepted(self):
        plan = fixture_plan()
        plan["captions"] = [
            {"from_ms": 500, "to_ms": 1000, "text": "A complete"},
            {"from_ms": 1000, "to_ms": 1500, "text": "moment"},
        ]
        plan["caption_words"][1]["to_ms"] = 1000
        self.assertEqual(read_edit_manifest(envelope(plan))["captions"], plan["captions"])

    def test_words_displaced_from_their_caption_are_refused(self):
        plan = fixture_plan()
        plan["caption_words"] = [
            {"from_ms": 2000, "to_ms": 2250, "text": "A"},
            {"from_ms": 2300, "to_ms": 2600, "text": "complete"},
            {"from_ms": 2650, "to_ms": 3000, "text": "moment"},
        ]
        with self.assertRaises(PolicyError):
            read_edit_manifest(envelope(plan))

    def test_word_crossing_its_caption_end_is_refused(self):
        plan = copy.deepcopy(fixture_plan())
        plan["caption_words"][-1]["to_ms"] = 1600
        with self.assertRaises(PolicyError):
            read_edit_manifest(envelope(plan))


if __name__ == "__main__":
    unittest.main()
