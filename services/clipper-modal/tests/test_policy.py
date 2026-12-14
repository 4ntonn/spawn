import hashlib
import hmac
import json
import tempfile
import unittest
from pathlib import Path

from spawn_clipper.policy import (
    OPENSHORTS_COMMIT,
    PolicyError,
    _split_long_segments,
    assert_core_checkout,
    assert_direct_source_url,
    moment_picker,
    parse_import_request,
    parse_job_request,
    parse_render_request,
    refuse_publish_environment,
    sign_request,
    suggestion_document,
    verify_request,
    windows_from_transcript,
)


def _job(**overrides):
    body = {
        "job_id": "clipjob_abc",
        "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source?X-Amz-Signature=abc",
        "suggestion_put_url": "https://account.r2.cloudflarestorage.com/bucket/suggestion?X-Amz-Signature=def",
        "render_clips": False,
        "clip_put_urls": [],
        "max_clips": 3,
        "aspect": "9:16",
        "source_sha256": "ab" * 32,
        "source_bytes": 2048,
        "duration_ms": 30_000,
        "openshorts_commit": OPENSHORTS_COMMIT,
    }
    body.update(overrides)
    return json.dumps(body).encode()


class PolicyTest(unittest.TestCase):
    def test_pin_is_a_commit(self):
        self.assertEqual(len(OPENSHORTS_COMMIT), 40)
        self.assertTrue(OPENSHORTS_COMMIT.isalnum())

    def test_signature_round_trip_rejects_tampering_and_old_timestamps(self):
        body = _job()
        signature = sign_request("secret", "1000", "POST", "/v1/jobs", body)
        self.assertTrue(verify_request("secret", "1000", signature, "POST", "/v1/jobs", body, 1000))
        self.assertFalse(verify_request("other", "1000", signature, "POST", "/v1/jobs", body, 1000))
        self.assertFalse(verify_request("secret", "1000", signature, "GET", "/v1/jobs", body, 1000))
        self.assertFalse(verify_request("secret", "1000", signature, "POST", "/v1/jobs", body, 1401))

    def test_youtube_and_http_urls_are_rejected(self):
        for url in (
            "https://www.youtube.com/watch?v=abc",
            "https://youtu.be/abc",
            "http://account.r2.cloudflarestorage.com/bucket/source",
            "https://user:pw@account.r2.cloudflarestorage.com/bucket/source",
        ):
            with self.assertRaises(PolicyError):
                assert_direct_source_url(url)
        with self.assertRaises(PolicyError):
            parse_job_request(_job(source_get_url="https://www.youtube.com/watch?v=abc"))

    def test_every_import_platform_host_and_a_bad_port_are_rejected(self):
        for url in (
            "https://player.vimeo.com/video/1",
            "https://m.twitch.tv/videos/1",
            "https://mobile.twitter.com/a/status/1",
            "https://mobile.x.com/a/status/1",
            "https://m.tiktok.com/v/1",
            "https://vt.tiktok.com/abc",
            "https://account.r2.cloudflarestorage.com:abc/bucket/source",
        ):
            with self.assertRaises(PolicyError):
                assert_direct_source_url(url)
        assert_direct_source_url("https://account.r2.cloudflarestorage.com:443/bucket/source")

    def test_render_defaults_off_and_extra_urls_are_rejected(self):
        parsed = parse_job_request(_job())
        self.assertFalse(parsed["render_clips"])
        self.assertEqual(parsed["clip_put_urls"], [])
        with self.assertRaises(PolicyError):
            parse_job_request(
                _job(
                    render_clips=True,
                    clip_put_urls=["https://account.r2.cloudflarestorage.com/bucket/clip"],
                    max_clips=3,
                )
            )

    def test_cloud_tree_and_publish_keys_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "LICENSE").write_text("MIT License\n", encoding="utf-8")
            (root / "main.py").write_text("", encoding="utf-8")
            assert_core_checkout(root)
            (root / "cloud").mkdir()
            with self.assertRaises(PolicyError) as caught:
                assert_core_checkout(root)
            self.assertEqual(caught.exception.code, "OPENSHORTS_CLOUD_PRESENT")
        with self.assertRaises(PolicyError):
            refuse_publish_environment({"UPLOAD_POST_API_KEY": "secret", "BILLING_ENABLED": "0"})
        with self.assertRaises(PolicyError):
            refuse_publish_environment({"BILLING_ENABLED": "1"})
        refuse_publish_environment({"BILLING_ENABLED": "0"})

    def test_moment_picker_falls_back_for_unparseable_llm_base(self):
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "https://[llm.example.com/v1"}),
            ("transcript_windows_no_llm", False),
        )
        # An OpenAI-compatible client needs an http(s) base URL with a host
        # and a usable port. Anything else cannot be the local picker, so it
        # falls back like an unparseable base instead of recording
        # local_llm (and an audio_left_infra verdict) for it.
        for base in (
            "localhost:11434/v1",
            "//llm.example.com/v1",
            "ftp://localhost:11434/v1",
            "http:///v1",
            "http://localhost:99999/v1",
            "http://localhost:notaport/v1",
            # urlparse silently strips raw tab/CR/LF and accepts a raw
            # space in the host, but the HTTP client rejects the original
            # value, so these cannot be the picker.
            "http://llm example.com/v1",
            "https://llm.example.com/v1\n",
            "https://llm.example.com/v1\r\n",
            "https://llm.exam\tple.com/v1",
        ):
            self.assertEqual(
                moment_picker({"LLM_BASE_URL": base}),
                ("transcript_windows_no_llm", False),
                base,
            )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "http://[::1]:8000/v1"}),
            ("local_llm", False),
        )

    def test_moment_picker_recognises_other_loopback_spellings(self):
        for base in (
            "http://127.0.0.2:11434/v1",
            "http://[0:0:0:0:0:0:0:1]:8000/v1",
            "http://localhost.:8000/v1",
            "http://llm.localhost:8000/v1",
            "http://llm.localhost.:8000/v1",
            "http://127.1:11434/v1",
            "http://0x7f000001:11434/v1",
            "http://2130706433:11434/v1",
            "http://0177.0.0.1:11434/v1",
            "http://[::ffff:127.0.0.1]:8000/v1",
            "http://0.0.0.0:8000/v1",
            "http://0.0.0.1:11434/v1",
            "http://0.1:11434/v1",
            "http://1:11434/v1",
            "http://[::ffff:0.0.0.1]:8000/v1",
            "http://[::]:8000/v1",
        ):
            self.assertEqual(
                moment_picker({"LLM_BASE_URL": base}),
                ("local_llm", False),
                base,
            )
        self.assertEqual(
            moment_picker({"LLM_BASE_URL": "https://llm.example.com/v1"}),
            ("local_llm", True),
        )

    def test_transcript_windows_are_bounded_and_unscored(self):
        segments = [
            {"start_ms": 0, "end_ms": 8_000, "text": "Hello"},
            {"start_ms": 8_000, "end_ms": 16_000, "text": "there"},
            {"start_ms": 40_000, "end_ms": 50_000, "text": "later"},
        ]
        clips = windows_from_transcript(segments, 60_000, 3)
        self.assertGreaterEqual(len(clips), 1)
        self.assertLessEqual(len(clips), 3)
        for clip in clips:
            self.assertLessEqual(clip["out_ms"] - clip["in_ms"], 60_000)
            self.assertGreaterEqual(clip["in_ms"], 0)
        picker, leaves = moment_picker({})
        self.assertEqual(picker, "transcript_windows_no_llm")
        self.assertFalse(leaves)
        self.assertTrue(moment_picker({"GEMINI_API_KEY": "present"})[1])
        document = suggestion_document(
            {"job_id": "clipjob_abc", "duration_ms": 60_000, "render_clips": False},
            {"language": "en", "segments": segments},
            clips,
            moment=picker,
            audio_left_infra=False,
            frame={"width": 1920, "height": 1080},
        )
        self.assertEqual(document["version"], "spawn-clip-suggestion-v1")
        self.assertFalse(document["render_clips"])
        self.assertNotIn("secret", json.dumps(document))

    def test_transcript_windows_end_at_last_speech(self):
        # A window groups speech; dead air after its last segment is not speech.
        # One 8s burst in a 30-minute video must suggest 0-8s, not 0-60s.
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 8_000, "text": "Hello world"}],
            30 * 60_000, 4,
        )
        self.assertEqual([(c["in_ms"], c["out_ms"]) for c in clips], [(0, 8_000)])
        # A 42s gap must not stretch the first window to the next segment's start.
        clips = windows_from_transcript([
            {"start_ms": 0, "end_ms": 8_000, "text": "Hello"},
            {"start_ms": 50_000, "end_ms": 58_000, "text": "later"},
        ], 30 * 60_000, 4)
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips],
            [(0, 8_000), (50_000, 58_000)],
        )
        # Sparse bursts every 60s: each window is its burst, not a padded 60s.
        clips = windows_from_transcript([
            {"start_ms": 0, "end_ms": 8_000, "text": "a"},
            {"start_ms": 60_000, "end_ms": 68_000, "text": "b"},
            {"start_ms": 120_000, "end_ms": 128_000, "text": "c"},
        ], 30 * 60_000, 4)
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips],
            [(0, 8_000), (60_000, 68_000), (120_000, 128_000)],
        )

    def test_transcript_windows_keep_the_tail_of_one_long_segment(self):
        # One 90s segment used to suggest only (0, 60000): _window caps at
        # MAX_CLIP_MS and the flush reset start, so the 60-90s tail was dropped
        # without a trace. The same speech as three 30s segments suggested all
        # three windows, so one long segment must too.
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 90_000, "text": "Ninety seconds of speech"}],
            120_000, 4,
        )
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips],
            [(0, 60_000), (60_000, 90_000)],
        )
        # 150s in one segment: three windows, nothing dropped.
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 150_000, "text": "Two and a half minutes"}],
            180_000, 4,
        )
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips],
            [(0, 60_000), (60_000, 120_000), (120_000, 150_000)],
        )
        # One second past the cap: the tail is a 1s window, not lost.
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 61_000, "text": "Just past the cap"}],
            120_000, 4,
        )
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips],
            [(0, 60_000), (60_000, 61_000)],
        )
        # Exactly at the cap: unchanged, a single window.
        clips = windows_from_transcript(
            [{"start_ms": 0, "end_ms": 60_000, "text": "Exactly the cap"}],
            120_000, 4,
        )
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in clips], [(0, 60_000)]
        )

    def test_splitter_validates_before_chunking_huge_end_ms(self):
        # A corrupt segment with end_ms=10**12 used to make the splitter
        # yield ~17 million chunks for the main loop to iterate and skip,
        # where before the split it was a single skipped segment. The
        # splitter must validate first, so it yields nothing for it.
        huge = [{"start_ms": 0, "end_ms": 10**12, "text": "Corrupt timing"}]
        self.assertEqual(list(_split_long_segments(huge, 120_000)), [])
        self.assertEqual(windows_from_transcript(huge, 120_000, 4), [])
        # Same for a merely large corrupt end: bounded, not thousands of
        # chunks the loop then throws away.
        large = [{"start_ms": 0, "end_ms": 10**9, "text": "Corrupt timing"}]
        self.assertEqual(list(_split_long_segments(large, 120_000)), [])

    def test_splitter_skips_whole_segment_running_past_duration(self):
        # Before the split, a segment with end_ms past duration_ms was
        # skipped whole by the main loop. Splitting first changed that:
        # its in-range first chunk survived and suggested a clip. A long
        # segment that overruns the media is still skipped whole. The
        # segment must be longer than MAX_CLIP_MS, or no split happens.
        overrun = [{"start_ms": 0, "end_ms": 150_000, "text": "Overruns"}]
        self.assertEqual(list(_split_long_segments(overrun, 120_000)), [])
        self.assertEqual(windows_from_transcript(overrun, 120_000, 4), [])
        # Same when it overruns from the start: no in-range first chunk.
        self.assertEqual(
            windows_from_transcript(
                [{"start_ms": 0, "end_ms": 90_000, "text": "Overruns"}],
                60_000, 4,
            ),
            [],
        )
        # But a valid long segment inside the media still splits.
        self.assertEqual(
            [(c["in_ms"], c["out_ms"]) for c in windows_from_transcript(
                [{"start_ms": 0, "end_ms": 90_000, "text": "In range"}],
                120_000, 4,
            )],
            [(0, 60_000), (60_000, 90_000)],
        )

    def test_non_finite_transcript_timestamps_are_skipped_without_crashing(self):
        # Python's json.loads accepts Infinity/NaN by default, and an upstream
        # transcript can carry them. int(inf) raises OverflowError, which the
        # current (TypeError, ValueError) handler does not catch, so one bad
        # segment aborts clip planning entirely instead of being ignored.
        segments = [
            {"start_ms": float("inf"), "end_ms": 4_000, "text": "infinite start"},
            {"start_ms": 0, "end_ms": float("inf"), "text": "infinite end"},
            {"start_ms": float("nan"), "end_ms": 4_000, "text": "nan start"},
        ]
        self.assertEqual(windows_from_transcript(segments, 60_000, 3), [])

    def test_transcript_windows_keep_furthest_overlapping_speech_end(self):
        segments = [
            {"start_ms": 0, "end_ms": 8_000, "text": "Full sentence"},
            {"start_ms": 1_000, "end_ms": 2_000, "text": "Overlap"},
        ]
        for tail, expected in (
            ([], [(0, 8_000)]),
            ([{"start_ms": 50_000, "end_ms": 58_000, "text": "Later"}],
             [(0, 8_000), (50_000, 58_000)]),
        ):
            with self.subTest(tail=tail):
                clips = windows_from_transcript(segments + tail, 60_000, 2)
                self.assertEqual(
                    [(c["in_ms"], c["out_ms"]) for c in clips], expected
                )

    def test_transcript_windows_never_overlap_across_a_flush(self):
        # Overlapping segments can straddle a flush boundary: the next
        # segment starts inside the clip just suggested while its speech
        # runs past it. The next window must start where the suggested
        # clip ends, not re-suggest the covered speech in an overlapping
        # clip. Both flush paths (15s of speech, 45s window) are covered,
        # plus a segment lying entirely inside a suggested clip.
        cases = (
            ([{"start_ms": 0, "end_ms": 16_000, "text": "A"},
              {"start_ms": 15_000, "end_ms": 30_000, "text": "B"}],
             [(0, 16_000), (16_000, 30_000)]),
            ([{"start_ms": 0, "end_ms": 14_000, "text": "A"},
              {"start_ms": 13_000, "end_ms": 50_000, "text": "B"}],
             [(0, 14_000), (14_000, 50_000)]),
            ([{"start_ms": 0, "end_ms": 16_000, "text": "A"},
              {"start_ms": 15_000, "end_ms": 30_000, "text": "B"},
              {"start_ms": 15_500, "end_ms": 15_800, "text": "C"}],
             [(0, 16_000), (16_000, 30_000)]),
        )
        for segments, expected in cases:
            with self.subTest(segments=segments):
                clips = windows_from_transcript(segments, 120_000, 4)
                self.assertEqual(
                    [(c["in_ms"], c["out_ms"]) for c in clips], expected
                )

    def test_transcript_windows_only_spend_budget_on_usable_clips(self):
        for first_end, expected in (
            (500, [(50_000, 58_000)]),
            (1_000, [(0, 1_000)]),
        ):
            with self.subTest(first_end=first_end):
                clips = windows_from_transcript([
                    {"start_ms": 0, "end_ms": first_end, "text": "Hi"},
                    {"start_ms": 50_000, "end_ms": 58_000, "text": "Later"},
                ], 60_000, 1)
                self.assertEqual(
                    [(c["in_ms"], c["out_ms"]) for c in clips], expected
                )

    def test_signature_matches_hashlib(self):
        body = b"{}"
        expected = hmac.new(b"secret", b"50.POST./v1/jobs.{}", hashlib.sha256).hexdigest()
        self.assertEqual(sign_request("secret", "50", "POST", "/v1/jobs", body), expected)

    def test_render_request_is_nine_sixteen_and_rejects_platform_urls(self):
        body = json.dumps({
            "job_id": "render_clipjob_abc",
            "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source",
            "source_sha256": "ab" * 32,
            "source_bytes": 2048,
            "duration_ms": 30_000,
            "openshorts_commit": OPENSHORTS_COMMIT,
            "clips": [{
                "in_ms": 0,
                "out_ms": 8_000,
                "aspect": "9:16",
                "put_url": "https://account.r2.cloudflarestorage.com/bucket/clip",
            }],
        }).encode()
        parsed = parse_render_request(body)
        self.assertEqual(parsed["clips"][0]["aspect"], "9:16")
        with self.assertRaises(PolicyError):
            parse_render_request(body.replace(
                b"https://account.r2.cloudflarestorage.com/bucket/source",
                b"https://youtu.be/abc",
            ))

    def test_duplicate_keys_are_rejected_in_request_bodies(self):
        with self.assertRaises(PolicyError):
            parse_import_request(
                b'{"job_id": "srcimport_abc", "job_id": "srcimport_xyz",'
                b' "source_url": "https://example.com/a.mp4",'
                b' "put_url": "https://account.r2.cloudflarestorage.com/b/x?X-Amz-Signature=abc",'
                b' "max_bytes": 1, "max_bytes": 2048, "max_duration_ms": 30000}'
            )
        body = _job()
        with self.assertRaises(PolicyError):
            parse_job_request(body[:-1] + b', "max_clips": 1}')
        render = json.dumps({
            "job_id": "render_clipjob_abc",
            "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source",
            "source_sha256": "ab" * 32,
            "source_bytes": 2048,
            "duration_ms": 30_000,
            "openshorts_commit": OPENSHORTS_COMMIT,
            "clips": [{
                "in_ms": 0,
                "out_ms": 8_000,
                "aspect": "9:16",
                "put_url": "https://account.r2.cloudflarestorage.com/bucket/clip",
            }],
        })
        with self.assertRaises(PolicyError):
            parse_render_request((render[:-1] + ', "job_id": "render_clipjob_xyz"}').encode())
        with self.assertRaises(PolicyError):
            parse_render_request(
                render.replace('"out_ms": 8000', '"out_ms": 8000, "out_ms": 9000').encode()
            )

    def test_duplicate_clip_put_urls_are_rejected(self):
        put_url = "https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=abc"
        with self.assertRaises(PolicyError):
            parse_job_request(
                _job(render_clips=True, clip_put_urls=[put_url, put_url], max_clips=2)
            )
        clip = {"in_ms": 0, "out_ms": 8_000, "aspect": "9:16", "put_url": put_url}
        body = json.dumps({
            "job_id": "render_clipjob_dup",
            "source_get_url": "https://account.r2.cloudflarestorage.com/bucket/source",
            "source_sha256": "ab" * 32,
            "source_bytes": 2048,
            "duration_ms": 30_000,
            "openshorts_commit": OPENSHORTS_COMMIT,
            "clips": [clip, {**clip, "in_ms": 8_000, "out_ms": 16_000}],
        }).encode()
        with self.assertRaises(PolicyError):
            parse_render_request(body)

    def test_a_put_url_may_not_reuse_the_source_or_suggestion_url(self):
        # Duplicate clip put URLs are refused because two writes to one
        # signed URL overwrite each other; the same collision across roles
        # (a clip or suggestion PUT landing on the source object, or an
        # import PUT landing on its own direct source) destroys the input
        # the job is still reading.
        source = "https://account.r2.cloudflarestorage.com/bucket/source?X-Amz-Signature=abc"
        with self.assertRaises(PolicyError):
            parse_job_request(_job(suggestion_put_url=source))
        with self.assertRaises(PolicyError):
            parse_job_request(
                _job(render_clips=True, clip_put_urls=[source], max_clips=1)
            )
        suggestion = "https://account.r2.cloudflarestorage.com/bucket/suggestion?X-Amz-Signature=def"
        with self.assertRaises(PolicyError):
            parse_job_request(
                _job(render_clips=True, clip_put_urls=[suggestion], max_clips=1)
            )
        render = json.dumps({
            "job_id": "render_clipjob_collision",
            "source_get_url": source,
            "source_sha256": "ab" * 32,
            "source_bytes": 2048,
            "duration_ms": 30_000,
            "openshorts_commit": OPENSHORTS_COMMIT,
            "clips": [{
                "in_ms": 0, "out_ms": 8_000, "aspect": "9:16", "put_url": source,
            }],
        }).encode()
        with self.assertRaises(PolicyError):
            parse_render_request(render)
        with self.assertRaises(PolicyError):
            parse_import_request(json.dumps({
                "job_id": "srcimport_collision",
                "source_url": source,
                "put_url": source,
                "max_bytes": 2048,
                "max_duration_ms": 30_000,
            }).encode())

    def test_a_put_url_may_not_name_the_same_object_with_a_different_signature(self):
        # A presigned GET and a presigned PUT for one object never share a
        # string: the signature covers the method, so the query differs even
        # when host and path name the same object. Comparing whole URLs let
        # a PUT land on the source (or on another clip) as long as it was
        # signed separately, which is how signed URLs always arrive.
        source = "https://account.r2.cloudflarestorage.com/bucket/source?X-Amz-Signature=get"
        same_object = (
            "https://account.r2.cloudflarestorage.com/bucket/source?X-Amz-Signature=put",
            "https://ACCOUNT.r2.cloudflarestorage.com.:443/bucket/%73ource?X-Amz-Signature=put",
            "https://account.r2.cloudflarestorage.com/bucket/other/../source?X-Amz-Signature=put",
        )
        for put in same_object:
            with self.subTest(put=put):
                with self.assertRaises(PolicyError):
                    parse_job_request(_job(source_get_url=source, suggestion_put_url=put))
                with self.assertRaises(PolicyError):
                    parse_job_request(_job(
                        source_get_url=source, render_clips=True,
                        clip_put_urls=[put], max_clips=1,
                    ))
                render = json.dumps({
                    "job_id": "render_clipjob_signed_collision",
                    "source_get_url": source,
                    "source_sha256": "ab" * 32,
                    "source_bytes": 2048,
                    "duration_ms": 30_000,
                    "openshorts_commit": OPENSHORTS_COMMIT,
                    "clips": [{
                        "in_ms": 0, "out_ms": 8_000, "aspect": "9:16", "put_url": put,
                    }],
                }).encode()
                with self.assertRaises(PolicyError):
                    parse_render_request(render)
                with self.assertRaises(PolicyError):
                    parse_import_request(json.dumps({
                        "job_id": "srcimport_signed_collision",
                        "source_url": source,
                        "put_url": put,
                        "max_bytes": 2048,
                        "max_duration_ms": 30_000,
                    }).encode())
        # Two clips signed separately for one object overwrite each other too.
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                render_clips=True, max_clips=2,
                clip_put_urls=[
                    "https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=one",
                    "https://account.r2.cloudflarestorage.com/bucket/clip?X-Amz-Signature=two",
                ],
            ))
        # A different path under a different signature stays a different object.
        parse_job_request(_job(source_get_url=source))

    def test_a_put_url_may_not_name_the_same_object_with_an_encoded_spelling(self):
        # Percent-encoding a reserved character or a UTF-8 sequence is a
        # spelling of the literal path, not a different object: the HTTP
        # client sends "caf%C3%A9" for a literal "café" and "a%2Bb" names
        # the "a+b" key. Folding only percent-encoded unreserved
        # characters let a separately signed PUT land on the source
        # object under either spelling.
        for source, put in (
            (
                "https://account.r2.cloudflarestorage.com/bucket/caf%C3%A9?X-Amz-Signature=get",
                "https://account.r2.cloudflarestorage.com/bucket/café?X-Amz-Signature=put",
            ),
            (
                "https://account.r2.cloudflarestorage.com/bucket/a+b?X-Amz-Signature=get",
                "https://account.r2.cloudflarestorage.com/bucket/a%2Bb?X-Amz-Signature=put",
            ),
        ):
            with self.subTest(put=put):
                with self.assertRaises(PolicyError):
                    parse_job_request(_job(source_get_url=source, suggestion_put_url=put))
        # A genuinely different object stays accepted.
        parse_job_request(_job(
            source_get_url="https://account.r2.cloudflarestorage.com/bucket/caf%C3%A9?X-Amz-Signature=get",
            suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/caf%C3%A8?X-Amz-Signature=put",
        ))
        # An encoded slash names the same flat S3/R2 key as a literal
        # separator ("a%2Fb" is the key "a/b"), so a PUT under either
        # spelling may not land on the source, and two clips may not
        # split the spellings between them. A key holding the literal
        # characters "%2F" arrives as "%252F" and stays distinct.
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                source_get_url="https://account.r2.cloudflarestorage.com/bucket/a/b?X-Amz-Signature=get",
                suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/a%2Fb?X-Amz-Signature=put",
            ))
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                source_get_url="https://account.r2.cloudflarestorage.com/bucket/a%2Fb?X-Amz-Signature=get",
                suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/a/b?X-Amz-Signature=put",
            ))
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                render_clips=True, max_clips=2,
                clip_put_urls=[
                    "https://account.r2.cloudflarestorage.com/bucket/a/b?X-Amz-Signature=one",
                    "https://account.r2.cloudflarestorage.com/bucket/a%2Fb?X-Amz-Signature=two",
                ],
            ))
        parse_job_request(_job(
            source_get_url="https://account.r2.cloudflarestorage.com/bucket/a/b?X-Amz-Signature=get",
            suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/a%252Fb?X-Amz-Signature=put",
        ))
        # A ";params" suffix on the final segment is part of the object
        # name: distinct takes stay distinct objects even when the rest
        # of the name is spelled differently, while the same suffix
        # under an encoded spelling still names the same object.
        parse_job_request(_job(
            source_get_url="https://account.r2.cloudflarestorage.com/bucket/Café;take01.mov?X-Amz-Signature=get",
            suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/Caf%C3%A9;take02.mov?X-Amz-Signature=put",
        ))
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                source_get_url="https://account.r2.cloudflarestorage.com/bucket/Café;take01.mov?X-Amz-Signature=get",
                suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/Caf%C3%A9;take01.mov?X-Amz-Signature=put",
            ))
        # A trailing bare ";" is likewise part of the key: "file;" and
        # "file" are distinct objects, while the encoded spelling of
        # the semicolon still names the same object as the literal one.
        parse_job_request(_job(
            source_get_url="https://account.r2.cloudflarestorage.com/bucket/file;?X-Amz-Signature=get",
            suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/file?X-Amz-Signature=put",
        ))
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                source_get_url="https://account.r2.cloudflarestorage.com/bucket/a;b?X-Amz-Signature=get",
                suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/a%3Bb?X-Amz-Signature=put",
            ))
        with self.assertRaises(PolicyError):
            parse_job_request(_job(
                source_get_url="https://account.r2.cloudflarestorage.com/bucket/file;?X-Amz-Signature=get",
                suggestion_put_url="https://account.r2.cloudflarestorage.com/bucket/file%3B?X-Amz-Signature=put",
            ))

    def test_encoded_dot_segments_remain_object_key_data(self):
        import httpx

        root = "https://account.r2.cloudflarestorage.com"
        # The transport preserves these encoded segments. S3 decodes the
        # key but does not treat its period-only segments as directories.
        for path in ("/bucket/a%2F..%2Fb", "/bucket/a/%2E%2E/b", "/bucket/%2e"):
            self.assertEqual(httpx.URL(root + path).raw_path, path.encode())
        for source, put in (
            ("/bucket/a%2F..%2Fb", "/bucket/b"),
            ("/bucket/b", "/bucket/a%2F..%2Fb"),
            ("/bucket/%2e", "/bucket/"),
            ("/bucket/%2e", "/bucket"),
        ):
            with self.subTest(source=source, put=put):
                parse_job_request(_job(
                    source_get_url=root + source + "?X-Amz-Signature=get",
                    suggestion_put_url=root + put + "?X-Amz-Signature=put",
                ))
        for source, put in (
            ("/bucket/a%2F..%2Fb", "/bucket/a/%2E%2E/b"),
            ("/bucket/%2e", "/bucket/%2E"),
            ("/bucket/.", "/bucket"),
        ):
            with self.subTest(source=source, put=put):
                with self.assertRaises(PolicyError):
                    parse_job_request(_job(
                        source_get_url=root + source + "?X-Amz-Signature=get",
                        suggestion_put_url=root + put + "?X-Amz-Signature=put",
                    ))

    def test_direct_source_url_rejects_private_hosts_non_443_ports_and_platform_subdomains(self):
        for url in (
            "https://169.254.169.254/latest/meta-data",
            "https://127.0.0.1/source.mp4",
            "https://localhost/source.mp4",
            "https://metadata.google.internal/computeMetadata/v1",
            "https://account.r2.cloudflarestorage.com:8443/bucket/source",
            "https://account.r2.cloudflarestorage.com../bucket/source",
            "https://m.facebook.com/watch?v=1",
            "https://m.instagram.com/reel/1",
            "https://m.vimeo.com/123",
            "https://api.x.com/1",
            "https://sub.twitch.tv/1",
        ):
            with self.subTest(url=url):
                with self.assertRaises(PolicyError) as caught:
                    assert_direct_source_url(url)
                self.assertEqual(caught.exception.code, "URL_INGEST_DISABLED")
        assert_direct_source_url("https://account.r2.cloudflarestorage.com./bucket/source")
        assert_direct_source_url("https://account.r2.cloudflarestorage.com:443/bucket/source")


if __name__ == "__main__":
    unittest.main()
