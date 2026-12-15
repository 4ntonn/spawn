"""A face box is normalized against the sampled frame, not the first frame.

The importer copy path stores a source whose resolution changes mid-file
(a splice or a screen-recording resize) as-is, and the manual render already
crosses that change. The face-track sample taken after the change is a
smaller (or larger) image than the frame probed at open, and the detector
box is in that sampled image's pixels: normalizing it by the first frame's
dimensions drags the suggested crop away from the face, and a face past the
first frame's edge is clamped to an empty intersection and dropped.
"""
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from spawn_clipper import runner

# The frame probed when the capture opened, before the resize.
FRAME = {"width": 1920, "height": 1080}


def attach(shape, box):
    image = types.SimpleNamespace(shape=shape)
    capture = types.SimpleNamespace(
        # The decoded sample is at the midpoint of the 0-2000 ms clip.
        get=lambda prop: 1000 if prop == cv2.CAP_PROP_POS_MSEC else 30,
        set=lambda *_: True,
        read=lambda: (True, image), release=lambda: None,
    )
    cv2 = types.SimpleNamespace(
        VideoCapture=lambda _: capture, CAP_PROP_FPS=1, CAP_PROP_POS_MSEC=0)
    main = types.SimpleNamespace(
        detect_face_candidates=lambda _: [{"score": 1, "box": box}])
    clip = {
        "in_ms": 0, "out_ms": 2000, "aspect": "9:16",
        "face_track": None, "crop": runner._center_crop(FRAME, "9:16"),
    }
    with patch.dict("sys.modules", {"cv2": cv2, "main": main}):
        runner._attach_face_tracks(Path("source.mp4"), [clip], FRAME)
    return clip


class FaceTrackSampleSizeTest(unittest.TestCase):
    def test_box_normalizes_against_the_sampled_frame(self):
        # Sampled after a resize to 1280x720; the face is centred in that
        # frame (x 490..790 of 1280). Normalizing by the 1920-wide first
        # frame reported its centre at 0.333 and dragged the crop left.
        clip = attach((720, 1280, 3), (490, 220, 300, 300))
        track = clip["face_track"][0]
        self.assertAlmostEqual(track["x"], 490 / 1280)
        self.assertAlmostEqual(track["y"], 220 / 720)
        self.assertAlmostEqual(track["width"], 300 / 1280)
        self.assertAlmostEqual(track["height"], 300 / 720)
        # A centred face keeps the centred 9:16 strip.
        self.assertAlmostEqual(
            clip["crop"]["x"], (1 - clip["crop"]["width"]) / 2)

    def test_face_past_the_first_frames_edge_is_kept(self):
        # Sampled after a resize up to 3840x2160; the face sits wholly past
        # the first frame's 1920 edge, so clamping to that frame emptied
        # the intersection and dropped a plainly visible face.
        clip = attach((2160, 3840, 3), (2400, 800, 400, 400))
        track = clip["face_track"][0]
        self.assertAlmostEqual(track["x"], 2400 / 3840)
        self.assertAlmostEqual(track["width"], 400 / 3840)


if __name__ == "__main__":
    unittest.main()
