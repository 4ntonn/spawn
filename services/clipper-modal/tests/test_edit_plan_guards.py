import copy
import hashlib
import json
import unittest
from pathlib import Path

from spawn_clipper.edit_plan import compiled_render_clip, read_edit_manifest
from spawn_clipper.policy import PolicyError


def _fixture():
    return json.loads((Path(__file__).parent / "fixtures" / "clip-edit-v2.json").read_text())


def _envelope(plan):
    encoded = json.dumps(plan, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return {
        "version": "spawn.clip-edit.v2",
        "canonical_json": encoded,
        "sha256": hashlib.sha256(encoded.encode()).hexdigest(),
    }


def _render_clip(manifest):
    plan = read_edit_manifest(manifest)
    return {
        "in_ms": plan["spans"][0]["source_in_ms"],
        "out_ms": plan["spans"][0]["source_out_ms"],
        "aspect": "9:16",
        "edit_manifest": manifest,
        "put_url": "https://objects.example.test/output.mp4",
    }


class EditPlanStrictTypeGuardsTest(unittest.TestCase):
    def test_rejects_null_outer_caption_words_when_manifest_omits_caption_words(self):
        plan = read_edit_manifest(_fixture())
        del plan["caption_words"]
        manifest = _envelope(plan)
        clip = {**_render_clip(manifest), "caption_words": None}
        with self.assertRaisesRegex(PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
            compiled_render_clip(clip)

    def test_rejects_bool_int_equality_coercion_in_outer_clip_fields(self):
        plan = read_edit_manifest(_fixture())
        plan["crop"] = {"x": 0, "y": 0, "width": 1, "height": 1}
        plan["captions"] = [{"from_ms": 0, "to_ms": 1, "text": "Hi"}]
        plan["caption_words"] = [{"from_ms": 0, "to_ms": 1, "text": "Hi"}]
        plan["caption_style"]["outline_width"] = 1
        plan["caption_style"]["shadow"] = 0
        manifest = _envelope(plan)
        base = _render_clip(manifest)

        bool_spoofs = [
            ("crop", {"x": False, "y": False, "width": True, "height": True}),
            ("captions", [{"from_ms": False, "to_ms": True, "text": "Hi"}]),
            ("caption_words", [{"from_ms": False, "to_ms": True, "text": "Hi"}]),
            ("caption_style", {**plan["caption_style"], "outline_width": True}),
            ("caption_style", {**plan["caption_style"], "enabled": 1}),
        ]
        for field, spoofed in bool_spoofs:
            with self.subTest(field=field, spoofed=spoofed):
                with self.assertRaisesRegex(PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
                    compiled_render_clip({**base, field: spoofed})

    def test_rejects_non_dict_clip_with_policy_error_instead_of_type_error(self):
        for bad_clip in (None, [], "clip", 42):
            with self.subTest(bad_clip=bad_clip):
                with self.assertRaisesRegex(PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
                    compiled_render_clip(bad_clip)  # type: ignore[arg-type]

    def test_accepts_exact_matching_outer_fields_including_int_float_crop_equivalence(self):
        plan = read_edit_manifest(_fixture())
        plan["crop"] = {"x": 0, "y": 0, "width": 1, "height": 1}
        manifest = _envelope(plan)
        clip = {
            **_render_clip(manifest),
            "framing": plan["framing"],
            "crop": {"x": 0.0, "y": 0.0, "width": 1.0, "height": 1.0},
            "captions": copy.deepcopy(plan["captions"]),
            "caption_words": copy.deepcopy(plan["caption_words"]),
            "caption_style": copy.deepcopy(plan["caption_style"]),
        }
        compiled = compiled_render_clip(clip)
        self.assertEqual(compiled["crop"], plan["crop"])
        self.assertEqual(compiled["caption_words"], plan["caption_words"])

    def test_rejects_non_canonical_encodings_of_the_same_plan(self):
        # canonical_json's sha256 is the manifest identity, so re-encodings of
        # one plan must not each mint a valid manifest with a different hash.
        fixture = _fixture()
        plan = json.loads(fixture["canonical_json"])
        variants = [
            json.dumps(plan, indent=2, sort_keys=True, ensure_ascii=False),
            json.dumps(dict(reversed(list(plan.items()))),
                       separators=(",", ":"), ensure_ascii=False),
            fixture["canonical_json"].replace("complete", "compl\\u0065te"),
            fixture["canonical_json"].replace('"y_pct":56.25', '"y_pct":56.250'),
            fixture["canonical_json"] + " ",
        ]
        for encoded in variants:
            manifest = {
                "version": "spawn.clip-edit.v2",
                "canonical_json": encoded,
                "sha256": hashlib.sha256(encoded.encode()).hexdigest(),
            }
            with self.subTest(encoded=encoded[:40]), self.assertRaisesRegex(
                    PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
                read_edit_manifest(manifest)

    def test_accepts_typescript_number_formatting_in_canonical_json(self):
        # The shared fixture is produced by TypeScript: JS writes 0.00001 in
        # decimal (Python json would write 1e-05) and integral floats as 1.
        encoded = _fixture()["canonical_json"].replace(
            '"crop":{"height":1,"width":1,"x":0,"y":0}',
            '"crop":{"height":1,"width":0.99999,"x":0.00001,"y":0}')
        manifest = {
            "version": "spawn.clip-edit.v2",
            "canonical_json": encoded,
            "sha256": hashlib.sha256(encoded.encode()).hexdigest(),
        }
        self.assertEqual(read_edit_manifest(manifest)["crop"]["x"], 0.00001)


if __name__ == "__main__":
    unittest.main()
