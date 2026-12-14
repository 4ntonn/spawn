import hashlib
import json
import unittest
from pathlib import Path

from spawn_clipper.edit_plan import read_edit_manifest
from spawn_clipper.policy import PolicyError, validate_caption_words, validate_captions

BLANK = "\u200b\u2060\ufeff\u00ad\ufe0f\u2800\u3164"


def envelope(plan):
    encoded = json.dumps(plan, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return {"version": "spawn.clip-edit.v2", "canonical_json": encoded,
            "sha256": hashlib.sha256(encoded.encode()).hexdigest()}


class CaptionBlankRenderingTest(unittest.TestCase):
    def test_blank_rendering_caption_and_word_are_refused(self):
        with self.assertRaises(PolicyError):
            validate_captions([{"from_ms": 0, "to_ms": 1000, "text": BLANK}], 1000)
        with self.assertRaises(PolicyError):
            validate_caption_words([{"from_ms": 0, "to_ms": 1000, "text": BLANK}], 1000)

    def test_lone_combining_mark_caption_and_word_are_refused(self):
        # Mn/Me marks have no base character to render on: a caption or
        # word of only combining marks burns an empty subtitle line, but
        # the marks are not whitespace/Cf/blank fillers, so they passed
        # has_visible_text. Marks on a visible base stay accepted below.
        for text in ("\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"):
            with self.subTest(text=text):
                with self.assertRaises(PolicyError):
                    validate_captions(
                        [{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)
                with self.assertRaises(PolicyError):
                    validate_caption_words(
                        [{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)

    def test_combining_marks_on_a_visible_base_still_pass(self):
        text = "cafe\u0301"
        validate_captions([{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)
        validate_caption_words(
            [{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)

    def test_visible_text_with_joiner_still_passes(self):
        # ZWNJ inside Persian text is part of visible words, not blank.
        text = "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645"
        validate_captions([{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)
        validate_caption_words([{"from_ms": 0, "to_ms": 1000, "text": text}], 1000)

    def test_blank_rendering_manifest_cues_are_refused(self):
        fixture = json.loads(
            (Path(__file__).parent / "fixtures" / "clip-edit-v2.json").read_text())
        # Keep captions consistent with the words so the refusal can only
        # come from the blank-rendering text itself.
        plan = read_edit_manifest(fixture)
        for word in plan["caption_words"]:
            word["text"] = "\u200b"
        plan["captions"][0]["text"] = " ".join(
            word["text"] for word in plan["caption_words"])
        with self.assertRaises(PolicyError):
            read_edit_manifest(envelope(plan))


if __name__ == "__main__":
    unittest.main()
