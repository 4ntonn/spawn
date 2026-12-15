import copy
import hashlib
import json
import math
import shutil
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper.edit_plan import compiled_render_clip, read_edit_manifest
from spawn_clipper.policy import OPENSHORTS_COMMIT, PolicyError, parse_render_request
from spawn_clipper.runner import _ass, render_chosen


def fixture():
    return json.loads((Path(__file__).parent / "fixtures" / "clip-edit-v2.json").read_text())


def envelope(plan):
    encoded = json.dumps(plan, separators=(",", ":"), sort_keys=True, ensure_ascii=False)
    return {"version": "spawn.clip-edit.v2", "canonical_json": encoded,
            "sha256": hashlib.sha256(encoded.encode()).hexdigest()}


def render_clip(manifest):
    plan = read_edit_manifest(manifest)
    return {"in_ms": plan["spans"][0]["source_in_ms"], "out_ms": plan["spans"][0]["source_out_ms"],
            "aspect": "9:16", "edit_manifest": manifest,
            "put_url": "https://objects.example.com/output.mp4"}


class EditManifestTest(unittest.TestCase):
    def test_shared_typescript_fixture_keeps_exact_source_and_caption_time(self):
        manifest = fixture()
        plan = read_edit_manifest(manifest, source_sha256="ab" * 32, source_duration_ms=6000)
        self.assertEqual(plan["duration_ms"], 3000)
        clip = render_clip(manifest)
        self.assertEqual(compiled_render_clip(clip)["caption_words"], plan["caption_words"])
        self.assertEqual(plan["caption_words"][1], {"from_ms": 800, "to_ms": 1100, "text": "complete"})

    def test_cue_text_rejects_control_and_bidi_characters(self):
        # Captions and words must agree, so both change together: the refusal
        # can only come from the character itself.
        def with_word(text):
            plan = read_edit_manifest(fixture())
            plan["caption_words"][0]["text"] = text
            plan["captions"] = [{
                "from_ms": plan["caption_words"][0]["from_ms"],
                "to_ms": plan["caption_words"][-1]["to_ms"],
                "text": " ".join(word["text"] for word in plan["caption_words"]),
            }]
            return envelope(plan)

        for text in ("pay\nevil", "pay evil"):
            with self.subTest(text=text):
                parsed = read_edit_manifest(with_word(text))
                self.assertEqual(parsed["caption_words"][0]["text"], text)
        for text in ("pay \u202eevil", "pay \x7fevil", "pay \x00evil"):
            with self.subTest(text=text), self.assertRaises(PolicyError):
                read_edit_manifest(with_word(text))

    def test_rejects_changed_original_source_and_conflicting_outer_values(self):
        manifest = fixture()
        with self.assertRaises(PolicyError):
            read_edit_manifest(manifest, source_sha256="ef" * 32)
        with self.assertRaises(PolicyError):
            read_edit_manifest(manifest, source_duration_ms=7000)
        for field, value in (("in_ms", 1100), ("out_ms", 3900), ("aspect", "16:9"),
                             ("framing", "contain"), ("captions", [])):
            with self.subTest(field=field), self.assertRaises(PolicyError):
                compiled_render_clip({**render_clip(manifest), field: value})
        with self.assertRaises(PolicyError):
            read_edit_manifest({**manifest, "canonical_json": manifest["canonical_json"].replace("complete", "changed")})

    def test_rejects_invalid_compiled_intervals_and_unimplemented_edits(self):
        original = read_edit_manifest(fixture())
        mutations = [
            lambda plan: plan.update(duration_ms=2900),
            lambda plan: plan["spans"][0].update(output_in_ms=1),
            lambda plan: plan["spans"][0].update(rate=2),
            lambda plan: plan["spans"][0].update(source_in_ms=True),
            lambda plan: plan["spans"].append(copy.deepcopy(plan["spans"][0])),
            lambda plan: plan["caption_words"][0].update(to_ms=4000),
            lambda plan: plan["caption_words"][0].update(text="different"),
            lambda plan: plan["crop"].update(width=float("inf")),
            lambda plan: plan["crop"].update(width=10 ** 500),
            lambda plan: plan.update(extra="unrecognized"),
        ]
        for change in mutations:
            plan = copy.deepcopy(original)
            change(plan)
            with self.subTest(plan=plan), self.assertRaises(PolicyError):
                read_edit_manifest(envelope(plan))
        encoded = fixture()["canonical_json"].replace('"duration_ms":3000', '"duration_ms":3000,"duration_ms":3000')
        with self.assertRaises(PolicyError):
            read_edit_manifest({"version": "spawn.clip-edit.v2", "canonical_json": encoded,
                                "sha256": hashlib.sha256(encoded.encode()).hexdigest()})

    def test_caption_words_match_captions_under_caseless_folding(self):
        plan = read_edit_manifest(fixture())
        plan["captions"] = [{"from_ms": 0, "to_ms": 3000, "text": "STRASSE ΟΔΟΣ"}]
        plan["caption_words"] = [
            {"from_ms": 0, "to_ms": 1400, "text": "straße"},
            {"from_ms": 1500, "to_ms": 3000, "text": "οδοσ"},
        ]
        parsed = read_edit_manifest(envelope(plan))
        self.assertEqual(parsed["caption_words"], plan["caption_words"])

    def test_caseless_caption_words_admitted_by_the_manifest_render_as_karaoke(self):
        plan = read_edit_manifest(fixture())
        plan["captions"] = [{"from_ms": 0, "to_ms": 3000, "text": "STRASSE ΟΔΟΣ"}]
        plan["caption_words"] = [
            {"from_ms": 0, "to_ms": 1400, "text": "straße"},
            {"from_ms": 1500, "to_ms": 3000, "text": "οδοσ"},
        ]
        clip = compiled_render_clip(render_clip(envelope(plan)))
        document = _ass(clip["captions"], clip["caption_words"], duration_ms=clip["out_ms"] - clip["in_ms"],
                        caption_style=clip["caption_style"])
        # The sentence fallback would draw both words without a highlight.
        green = r"{\c&HA9FF4C&}"
        self.assertIn(green + "STRASSE", document)
        self.assertIn(green + "ΟΔΟΣ", document)

    def test_adjacent_sentence_fallback_remains_untimed(self):
        plan = read_edit_manifest(fixture())
        del plan["caption_words"]
        plan["captions"] = [{"from_ms": 0, "to_ms": 1500, "text": "First voice"},
                            {"from_ms": 1500, "to_ms": 3000, "text": "Second voice"}]
        parsed = read_edit_manifest(envelope(plan))
        self.assertEqual(parsed["captions"], plan["captions"])
        self.assertNotIn("caption_words", parsed)

    def test_caption_words_match_captions_listed_out_of_order(self):
        # _cues allows out-of-order non-overlapping caption listings; the
        # word comparison must read them in time order like the words.
        plan = read_edit_manifest(fixture())
        plan["captions"] = [{"from_ms": 1500, "to_ms": 3000, "text": "Second voice"},
                            {"from_ms": 0, "to_ms": 1500, "text": "First voice"}]
        plan["caption_words"] = [
            {"from_ms": 0, "to_ms": 700, "text": "First"},
            {"from_ms": 800, "to_ms": 1400, "text": "voice"},
            {"from_ms": 1500, "to_ms": 2200, "text": "Second"},
            {"from_ms": 2300, "to_ms": 3000, "text": "voice"},
        ]
        parsed = read_edit_manifest(envelope(plan))
        self.assertEqual(parsed["captions"], plan["captions"])
        self.assertEqual(parsed["caption_words"], plan["caption_words"])

    def test_out_of_order_captions_admitted_by_the_manifest_render_as_karaoke(self):
        # Admission compares captions in time order, so the renderer's
        # karaoke match must too; joining them in listing order silently
        # dropped the word highlight to the sentence fallback.
        plan = read_edit_manifest(fixture())
        plan["captions"] = [{"from_ms": 1500, "to_ms": 3000, "text": "Second voice"},
                            {"from_ms": 0, "to_ms": 1500, "text": "First voice"}]
        plan["caption_words"] = [
            {"from_ms": 0, "to_ms": 700, "text": "First"},
            {"from_ms": 800, "to_ms": 1400, "text": "voice"},
            {"from_ms": 1500, "to_ms": 2200, "text": "Second"},
            {"from_ms": 2300, "to_ms": 3000, "text": "voice"},
        ]
        clip = compiled_render_clip(render_clip(envelope(plan)))
        document = _ass(clip["captions"], clip["caption_words"], duration_ms=clip["out_ms"] - clip["in_ms"],
                        caption_style=clip["caption_style"])
        green = r"{\c&HA9FF4C&}"
        self.assertIn(green + "FIRST", document)
        self.assertIn(green + "SECOND", document)

    def test_worker_admission_binds_the_plan_and_keeps_legacy_request_unchanged(self):
        request = {"job_id": "render_edit_fixture", "source_get_url": "https://objects.example.com/source.mp4",
                   "source_sha256": "ab" * 32, "source_bytes": 2000, "duration_ms": 6000,
                   "openshorts_commit": OPENSHORTS_COMMIT, "clips": [render_clip(fixture())]}
        parsed = parse_render_request(json.dumps(request).encode())
        self.assertEqual(parsed["clips"][0], compiled_render_clip(request["clips"][0]))
        conflicting = copy.deepcopy(request)
        conflicting["clips"][0]["crop"] = {"x": 0, "y": 0, "width": 10 ** 500, "height": 1}
        with self.assertRaisesRegex(PolicyError, "RENDER_EDIT_MANIFEST_INVALID"):
            parse_render_request(json.dumps(conflicting).encode())
        request["source_sha256"] = "ef" * 32
        with self.assertRaises(PolicyError):
            parse_render_request(json.dumps(request).encode())
        del request["clips"][0]["edit_manifest"]
        self.assertEqual(parse_render_request(json.dumps(request).encode()), request)

    def test_four_multilingual_clips_fit_the_existing_request_limit(self):
        plan = read_edit_manifest(fixture())
        plan.update(source_duration_ms=60_000, duration_ms=60_000)
        plan["spans"][0].update(source_in_ms=0, source_out_ms=60_000, output_out_ms=60_000)
        plan["caption_words"] = [{"from_ms": index * 220, "to_ms": index * 220 + 180, "text": "あ" * 29}
                                 for index in range(256)]
        groups = [plan["caption_words"][index:index + 8] for index in range(0, 256, 8)]
        plan["captions"] = [{"from_ms": group[0]["from_ms"], "to_ms": group[-1]["to_ms"],
                             "text": " ".join(word["text"] for word in group)} for group in groups]
        request = {"job_id": "render_unicode", "source_get_url": "https://objects.example.com/source.mp4",
                   "source_sha256": plan["source_sha256"], "source_bytes": 2000, "duration_ms": 60_000,
                   "openshorts_commit": OPENSHORTS_COMMIT, "clips": [dict(clip, put_url=clip["put_url"] + str(index)) for index, clip in enumerate(render_clip(envelope(plan)) for _ in range(4))]}
        raw = json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode()
        self.assertLess(len(raw), 262_144)
        parsed = parse_render_request(raw)
        self.assertEqual(len(parsed["clips"]), 4)
        self.assertTrue(all(len(clip["caption_words"]) == 256 for clip in parsed["clips"]))
        request["clips"][0]["captions"] = plan["captions"]
        with self.assertRaises(PolicyError):
            parse_render_request(json.dumps(request, ensure_ascii=False, separators=(",", ":")).encode())


@unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "FFmpeg/libass required")
class EditRenderTest(unittest.TestCase):
    def test_native_render_binds_plan_and_preserves_cut_audio_and_timed_pixels(self):
        with tempfile.TemporaryDirectory(prefix="clip-edit-render-") as directory:
            root = Path(directory)
            source = root / "source.mp4"
            output = root / "output.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i",
                "color=c=red:s=320x568:r=20:d=6,drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,1)*lt(t,4)'",
                "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=1",
                "-f", "lavfi", "-i", "sine=frequency=660:sample_rate=48000:duration=3",
                "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=2",
                "-filter_complex", "[1:a][2:a][3:a]concat=n=3:v=0:a=1[a]",
                "-map", "0:v:0", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast",
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(source),
            ], check=True, capture_output=True)
            data = source.read_bytes()
            source_sha = hashlib.sha256(data).hexdigest()
            plan = read_edit_manifest(fixture())
            plan["source_sha256"] = source_sha
            manifest = envelope(plan)
            request = parse_render_request(json.dumps({
                "job_id": "render_edit_fixture", "source_get_url": "https://objects.example.com/source.mp4",
                "source_sha256": source_sha, "source_bytes": len(data), "duration_ms": 6000,
                "openshorts_commit": OPENSHORTS_COMMIT, "clips": [render_clip(manifest)],
            }).encode())

            def local_source(_url, destination, expected_bytes, expected_sha):
                self.assertEqual((expected_bytes, expected_sha), (len(data), source_sha))
                destination.write_bytes(data)

            def retained_output(url, body, content_type):
                self.assertEqual((url, content_type), ("https://objects.example.com/output.mp4", "video/mp4"))
                output.write_bytes(body)

            with patch("spawn_clipper.runner._download", side_effect=local_source), patch("spawn_clipper.runner._put", side_effect=retained_output):
                result = render_chosen(request)
            receipt = result["renders"][0]
            self.assertEqual(receipt["edit_manifest_sha256"], manifest["sha256"])
            self.assertEqual(receipt["sha256"], hashlib.sha256(output.read_bytes()).hexdigest())
            metadata = json.loads(subprocess.check_output([
                "ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(output),
            ]))
            video = next(stream for stream in metadata["streams"] if stream["codec_type"] == "video")
            self.assertEqual((video["width"], video["height"]), (720, 1280))
            self.assertAlmostEqual(float(metadata["format"]["duration"]), 3, delta=.08)
            self.assertTrue(any(stream["codec_type"] == "audio" for stream in metadata["streams"]))

            def frame(at):
                return subprocess.check_output(["ffmpeg", "-v", "error", "-ss", str(at), "-i", str(output),
                                                "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"])

            early = frame(.2)
            self.assertLess(early[0], 40)
            self.assertGreater(early[2], 200)
            green = lambda pixels: sum(1 for at in range(0, len(pixels), 3)
                                       if pixels[at + 1] > 180 and pixels[at + 1] > pixels[at] * 1.5 and pixels[at + 2] < 230)
            self.assertEqual(green(early), 0)
            self.assertGreater(green(frame(.9)), 500)
            self.assertEqual(green(frame(2)), 0)
            audio = subprocess.check_output(["ffmpeg", "-v", "error", "-ss", "0.2", "-i", str(output),
                                             "-t", "0.2", "-vn", "-ac", "1", "-ar", "48000", "-f", "f32le", "-"])
            samples = struct.unpack(f"<{len(audio) // 4}f", audio)
            def energy(frequency):
                real = sum(value * math.cos(2 * math.pi * frequency * i / 48000) for i, value in enumerate(samples))
                imag = sum(value * math.sin(2 * math.pi * frequency * i / 48000) for i, value in enumerate(samples))
                return real * real + imag * imag
            self.assertGreater(energy(660), 20 * energy(220))


if __name__ == "__main__":
    unittest.main()
