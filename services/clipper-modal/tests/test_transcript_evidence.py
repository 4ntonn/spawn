import json
import math
import unittest
from copy import deepcopy

from spawn_clipper.policy import PolicyError, parse_job_request, suggestion_document
from spawn_clipper.runner import _transcript, _transcript_words
from spawn_clipper.transcript import MAX_SEGMENTS, MAX_TEXT_BYTES, normalize_transcript
from test_policy import _job


def normalized(raw, duration_ms=1_800_000):
    return normalize_transcript(raw, duration_ms, _transcript_words)


class TranscriptEvidenceTest(unittest.TestCase):
    def test_language_label_rejects_control_and_bidi_characters(self):
        for language in ("en\u202eevil", "en\nx", "en\x7f"):
            with self.subTest(language=language), self.assertRaisesRegex(PolicyError, "TRANSCRIPT_LANGUAGE_INVALID"):
                normalized({"language": language, "segments": []})
        self.assertEqual(normalized({"language": "en", "segments": []})["language"], "en")

    def test_segment_text_rejects_control_and_bidi_characters(self):
        for text in ("hello\u202eevil", "hello\x00world", "hello\x7f", "hello\u2066world"):
            with self.subTest(text=text), self.assertRaisesRegex(PolicyError, "TRANSCRIPT_TEXT_INVALID"):
                normalized({"segments": [{"start": 0, "end": 1, "text": text}]})
        # Tab/newline are ordinary transcript whitespace and stay allowed.
        value = normalized({"segments": [{"start": 0, "end": 1, "text": "line\nbreak\ttab"}]})
        self.assertEqual(value["segments"][0]["text"], "line\nbreak\ttab")

    def test_retains_beginning_middle_and_end_without_a_prefix_limit(self):
        segments = [{"start": i, "end": i + .75, "text": f"Sentence {i}."} for i in range(1800)]
        raw = {"language": "en", "segments": segments}
        evidence = normalized(raw)
        self.assertEqual(len(_transcript(raw, 1_800_000)["segments"]), 512)
        self.assertEqual(len(evidence["segments"]), 1800)
        for index in (0, 900, 1799):
            self.assertEqual(evidence["segments"][index]["text"], f"Sentence {index}.")
        self.assertEqual(evidence["evidence"]["input_segments"], 1800)
        self.assertEqual(evidence["evidence"]["retained_segments"], 1800)
        self.assertEqual(evidence["evidence"]["scope"], "returned_transcript")

    def test_preserves_complete_long_text_and_multibyte_accounting(self):
        text = "This complete thought must survive. " * 40 + "終了。"
        value = normalized({"segments": [{"start": 1, "end": 30, "text": text}]})
        self.assertEqual(value["segments"][0]["text"], text)
        self.assertEqual(value["evidence"]["text_bytes"], len(text.encode("utf-8")))

    def test_accounts_for_empty_segments_without_claiming_silence_until_eof(self):
        value = normalized({"segments": [
            {"text": "  "}, {"start": 5, "end": 6, "text": "Done."},
        ]})
        self.assertEqual(value["segments"][-1]["end_ms"], 6000)
        self.assertEqual(value["evidence"]["source_duration_ms"], 1_800_000)
        self.assertEqual(value["evidence"]["empty_segments"], 1)
        self.assertEqual(normalized({"segments": []})["segments"], [])

    def test_keeps_overlapping_speech_in_source_order(self):
        value = normalized({"segments": [
            {"start": 4, "end": 8, "text": "Second."},
            {"start": 1, "end": 6, "text": "First."},
        ]})
        self.assertEqual([s["text"] for s in value["segments"]], ["First.", "Second."])
        self.assertEqual(value["segments"][0]["end_ms"], 6000)

    def test_does_not_invent_partial_word_timing(self):
        raw = {"segments": [{"start": 0, "end": 2, "text": "Hello world", "words": [
            {"start": .1, "end": .4, "word": "Hello"},
            {"start": .6, "end": 1.3, "word": "world"},
        ]}]}
        valid = normalized(raw)
        self.assertEqual(valid["evidence"]["word_timed_segments"], 1)
        changed = deepcopy(raw)
        changed["segments"][0]["words"][1]["start"] = .3
        partial = normalized(changed)
        self.assertNotIn("words", partial["segments"][0])
        self.assertEqual(partial["evidence"]["word_timed_segments"], 0)
        changed["segments"][0]["words"][1]["start"] = True
        self.assertNotIn("words", normalized(changed)["segments"][0])
        changed["segments"][0]["words"][1]["start"] = 10 ** 500
        self.assertNotIn("words", normalized(changed)["segments"][0])

    def test_invalid_or_excessive_evidence_refuses_instead_of_slicing(self):
        for segment in (
            {"start": math.nan, "end": 1, "text": "invalid"},
            {"start": 10 ** 500, "end": 1, "text": "invalid"},
            {"start": True, "end": 1, "text": "invalid"},
            {"start": -1, "end": 1, "text": "invalid"},
            {"start": 0, "end": 1801, "text": "invalid"},
            {"start": 0, "end": 1, "text": "a" * 4001},
            {"start": 0, "end": 1, "text": "\ud800"},
        ):
            with self.subTest(segment=segment), self.assertRaises(PolicyError):
                normalized({"segments": [segment]})
        with self.assertRaisesRegex(PolicyError, "TRANSCRIPT_SEGMENT_LIMIT"):
            normalized({"segments": [{"text": ""}] * (MAX_SEGMENTS + 1)})
        with self.assertRaisesRegex(PolicyError, "TRANSCRIPT_TEXT_LIMIT"):
            normalized({"segments": [{"start": i, "end": i + 1, "text": "a" * 4000}
                                     for i in range(MAX_TEXT_BYTES // 4000 + 1)]})

    def test_word_limits_match_utf16_without_losing_the_sentence(self):
        text = "\U0001f600" * 33
        value = normalized({"segments": [{"start": 0, "end": 2, "text": text,
                            "words": [{"start": 0, "end": 2, "word": text}]}]})
        self.assertEqual(value["segments"][0]["text"], text)
        self.assertNotIn("words", value["segments"][0])
        self.assertEqual(value["evidence"]["word_timed_segments"], 0)

    def test_new_protocol_is_explicit_and_legacy_wire_remains_unchanged(self):
        old = parse_job_request(_job())
        self.assertNotIn("analysis_protocol", old)
        new = parse_job_request(_job(analysis_protocol="spawn.clip-transcript.v2"))
        value = suggestion_document(new, normalized({"segments": []}, 30_000), [],
                                    moment="transcript_windows_no_llm", audio_left_infra=False, frame=None)
        self.assertEqual(value["version"], "spawn-clip-suggestion-v2")
        self.assertEqual(value["source_sha256"], new["source_sha256"])
        legacy = suggestion_document(old, {"language": "en", "segments": []}, [],
                                     moment="transcript_windows_no_llm", audio_left_infra=False, frame=None)
        self.assertEqual(legacy["version"], "spawn-clip-suggestion-v1")
        self.assertNotIn("source_sha256", legacy)
        with self.assertRaisesRegex(PolicyError, "ANALYSIS_PROTOCOL_UNSUPPORTED"):
            parse_job_request(_job(analysis_protocol="invented"))
        with self.assertRaisesRegex(PolicyError, "ANALYSIS_RENDER_UNSUPPORTED"):
            parse_job_request(_job(analysis_protocol="spawn.clip-transcript.v2", render_clips=True,
                                  clip_put_urls=["https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=abc"] * 3))


if __name__ == "__main__":
    unittest.main()
