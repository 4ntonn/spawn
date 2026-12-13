import hashlib
import json
import unittest
from pathlib import Path

from spawn_clipper.edit_plan import read_edit_manifest
from spawn_clipper.policy import PolicyError, validate_captions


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


if __name__ == "__main__":
    unittest.main()
