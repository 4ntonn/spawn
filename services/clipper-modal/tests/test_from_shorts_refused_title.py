import unittest

from spawn_clipper import runner


class FromShortsRefusedTitleTest(unittest.TestCase):
    def test_refused_title_falls_back_to_hook(self):
        job = {"duration_ms": 30_000, "max_clips": 5, "aspect": "9:16"}
        transcript = {"language": "en", "segments": []}
        frame = {"width": 1920, "height": 1080}
        clips = runner._from_shorts(
            [
                {"start": 0.0, "end": 4.0, "title": "safe\u202eevil", "hook": "hook wins"},
                {"start": 5.0, "end": 9.0, "title": "bad\x00title", "hook": "clean hook"},
                {"start": 10.0, "end": 14.0, "title": "lone\ud800surrogate"},
                {"start": 15.0, "end": 19.0, "title": "valid title", "hook": "unused"},
            ],
            transcript,
            job,
            frame,
        )
        self.assertEqual(
            [clip["title"] for clip in clips],
            ["hook wins", "clean hook", None, "valid title"],
        )


if __name__ == "__main__":
    unittest.main()
