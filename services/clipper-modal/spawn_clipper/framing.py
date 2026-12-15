"""Scene-aware framing using the pinned, local OpenShorts reframe engine.

The engine's MediaPipe detector and smoothed camera follow a face throughout a
shot. Its scene classifier preserves the whole frame for groups and face-less
shots. This is not audio diarization or a promise to identify an active speaker.
No layout LLM, upload, moment picker, publishing, or watermark is invoked here.
"""
from __future__ import annotations

import math
import os
import subprocess
import sys
from pathlib import Path

from spawn_clipper.policy import PolicyError, assert_core_checkout
from spawn_clipper.camera_path import smooth_scene_camera, frame_aligned_commands

FRAMING_MODES = frozenset(("auto", "contain", "manual"))


def _whole_frame(source: Path, output: Path) -> None:
    """Never discard a subject when tracking is unavailable.

    Fit the picture as displayed. ``force_original_aspect_ratio`` measures the
    stored pixel grid and ignores the sample aspect ratio, so a source with
    wide pixels took the shape of its grid once ``setsar=1`` made them square:
    1440x1080 HDV at 4:3, a 16:9 picture, came out 4:3. Rewrite the grid to
    square pixels first; for a square-pixel source that pass leaves every
    frame untouched.
    """
    # 8-bit 4:2:0 like every other encode here; see runner._encode_vertical.
    subprocess.run([
        "ffmpeg", "-v", "error", "-y", "-protocol_whitelist", "file,pipe", "-i", str(source),
        "-vf", "scale='if(gte(dar,1080/1920),1080,max(2,trunc(1920*dar/2)*2))':"
        "'if(gte(dar,1080/1920),max(2,trunc(1080/dar/2)*2),1920)',"
        "pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1",
        "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
        "-c:v", "libx264", "-preset", "veryfast",
        "-pix_fmt", "yuv420p",
        "-crf", "20", "-maxrate", "6M", "-bufsize", "12M", "-c:a", "aac",
        "-movflags", "+faststart", str(output),
    ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=180)


def _valid_face_box(face_box) -> tuple[float, float, float, float] | None:
    if not isinstance(face_box, (tuple, list)) or len(face_box) != 4:
        return None
    coords: list[float] = []
    for value in face_box:
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            return None
        try:
            coord = float(value)
        except OverflowError:
            return None
        if not math.isfinite(coord):
            return None
        coords.append(coord)
    fx, fy, fw, fh = coords
    if fw <= 0 or fh <= 0:
        return None
    return (fx, fy, fw, fh)


def _face_safe_camera(base):
    """Retain upstream jitter rejection but keep an accepted face inside crop.

    Its fixed 25% dead zone plus 3px/frame pan can leave a moving face clipped.
    This safety boundary moves only as far as required to preserve the detected
    face with headroom; unconfirmed detection jumps do not move the camera.
    """
    class FaceSafeCamera(base):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            self.safe_zone_radius = self.crop_width * 0.10
            self._safe_face = None
            self._spawn_faces = []

        def begin_scene(self):
            super().begin_scene()
            self._safe_face = None

        def update_target(self, face_box):
            valid = _valid_face_box(face_box)
            super().update_target(valid)
            if valid is None:
                # No usable detection this frame: the previous face is
                # stale evidence, not this frame's. Keeping it recorded
                # the old box in _spawn_faces and kept constraining the
                # crop to where the face used to be, defeating
                # camera_path's "missing-data runs stay missing" rule.
                # (A valid but unconfirmed jump still holds the old
                # face below; only missing/invalid detections clear it.)
                self._safe_face = None
            elif abs(self.target_center_x - (valid[0] + valid[2] / 2)) < 1:
                self._safe_face = valid

        def get_crop_box(self, force_snap=False):
            x1, y1, x2, y2 = super().get_crop_box(force_snap=force_snap)
            if self._safe_face:
                fx, _fy, fw, _fh = self._safe_face
                pad = min(fw * .35, max(0, (self.crop_width - fw) / 2))
                left, right = fx - pad, fx + fw + pad
                if right - left <= self.crop_width:
                    x1 = min(max(x1, right - self.crop_width), left)
                else:
                    x1 = fx + fw / 2 - self.crop_width / 2
                max_x = max(0, self.video_width - self.crop_width)
                # Truncating the clamped float can drop x1 back below the
                # face bound it was just clamped to (a bound of 100.9 became
                # 100, clipping the padded face edge). Pick the nearest
                # integer inside the feasible interval when one exists.
                bounded = min(max(0, x1), max_x)
                if right - left <= self.crop_width:
                    lo = max(0, math.ceil(right - self.crop_width))
                    hi = min(math.floor(max_x), math.floor(left))
                else:
                    lo, hi = 0, math.floor(max_x)
                x1 = min(max(round(bounded), lo), hi) if lo <= hi else round(bounded)
                x1 = min(max(0, x1), math.floor(max_x))
                x2 = x1 + self.crop_width
                self.current_center_x = x1 + self.crop_width / 2
            self._spawn_faces.append(self._safe_face)
            return x1, y1, x2, y2
    return FaceSafeCamera



def _smooth_analysis(analyze):
    """Wrap the pinned engine's offline analysis, never its provider routing."""
    def analysis(input_video, boundaries, strategies, fps, width, height, camera, tracker):
        camera._spawn_faces = []
        # The pinned loop only calls update_target when tracking (or the
        # person fallback) succeeds. Observe completed detector samples so
        # a miss clears stale face evidence. Frames between detector samples
        # still hold their last evidence; a successful person fallback later
        # in the same iteration replaces the cleared value normally.
        get_target = getattr(tracker, "get_target", None)
        missing = object()
        own_target = getattr(tracker, "__dict__", {}).get("get_target", missing)
        if callable(get_target):
            def observed_target(*args, **kwargs):
                target = get_target(*args, **kwargs)
                if not target:
                    camera.update_target(None)
                return target
            tracker.get_target = observed_target
        try:
            xs = analyze(input_video, boundaries, strategies, fps, width, height, camera, tracker)
        finally:
            if callable(get_target):
                if own_target is missing:
                    tracker.__dict__.pop("get_target", None)
                else:
                    tracker.get_target = own_target
        expected_frames = max((end for _start, end in boundaries), default=0)
        if expected_frames <= 0 or len(xs) != expected_frames:
            raise RuntimeError("Camera trajectory does not cover the complete clip")
        faces = iter(camera._spawn_faces)
        # GENERAL/static frames do not call get_crop_box. Restore that indexing
        # before smoothing; a future upstream contract mismatch fails closed.
        if sum(x is not None for x in xs) != len(camera._spawn_faces):
            raise RuntimeError("Camera evidence does not match trajectory")
        aligned = [next(faces) if x is not None else None for x in xs]
        result = list(xs)
        for start, end in boundaries:
            start, end = max(0, start), min(len(xs), end)
            if start >= end or any(x is None for x in xs[start:end]):
                continue
            result[start:end] = smooth_scene_camera(
                xs[start:end], aligned[start:end], fps, camera.crop_width, width)
        return result
    return analysis

def reframe_clip(source: Path, output: Path, core_root: str, mode: str = "auto") -> str:
    """Return framing actually used, so fallback is visible in job logs.

    The input is already cut to the reviewed range. Existing manual/legacy
    crops are handled by runner rather than passing them through this engine.
    """
    if mode not in ("auto", "contain"):
        raise PolicyError("REQUEST_INVALID")
    if mode == "contain":
        _whole_frame(source, output)
        return "whole_frame"
    # Validate BEFORE mutating sys.path or the environment: a refused root
    # must leave neither behind for later imports in this process. A
    # missing core is the optional-framing whole-frame fallback, but a
    # cloud-present checkout is a policy refusal and surfaces as one.
    try:
        assert_core_checkout(core_root)
    except PolicyError as error:
        if error.code != "OPENSHORTS_CORE_MISSING":
            raise
        print("SPAWN framing fallback: PolicyError; preserving whole frame", flush=True)
        _whole_frame(source, output)
        return "whole_frame_fallback"
    # The engine modules are imported by bare name, so once a core checkout
    # has been loaded in this process a later call naming a different
    # checkout would silently reuse the first core's code while asserting
    # the second. Refuse that mismatch with the honest whole-frame fallback
    # instead of rendering with an unasserted engine.
    loaded_main = sys.modules.get("main")
    loaded_file = getattr(loaded_main, "__file__", None)
    if loaded_file and Path(loaded_file).resolve().parent != Path(core_root).resolve():
        print("SPAWN framing fallback: core already loaded from another checkout; preserving whole frame", flush=True)
        _whole_frame(source, output)
        return "whole_frame_fallback"
    inserted = core_root not in sys.path
    if inserted:
        sys.path.insert(0, core_root)
    # Set BEFORE imports and override cached module flags too. A rendering job
    # must never acquire a direct-provider path from deployment environment.
    # The overrides are scoped to this call: leaving them (and the core
    # checkout on sys.path, where its bare `main` module shadows any other)
    # behind would silently reconfigure every later job in this process.
    env_keys = ("AUTO_LAYOUT", "SCREENCAST_LAYOUT", "SPLIT_LAYOUT", "SPEAKER_SIGNAL", "SPEAKER_CUT",
                "REFRAME_ENGINE", "GENERAL_CONTENT_HEIGHT_RATIO")
    previous_env = {key: os.environ.get(key) for key in env_keys}
    for key in env_keys[:5]:
        os.environ[key] = "0"
    os.environ["REFRAME_ENGINE"] = "v2"
    os.environ["GENERAL_CONTENT_HEIGHT_RATIO"] = "0"
    try:
        import main
        import reframe_v2
        import screencast_layout
        import split_layout
        import active_speaker
        import layout_picker
        # Upstream defaults GENERAL to a 42%-height foreground, cropping
        # ~24% of landscape width. Here no-face/group means retain ALL content.
        reframe_v2.GENERAL_CONTENT_HEIGHT_RATIO = 0.0
        screencast_layout.ENABLED = False
        split_layout.ENABLED = False
        active_speaker.ENABLED = False
        active_speaker.CUT_MODE = False
        layout_picker.ENABLED = False
        layout_picker.SHADOW = False
        # Call v2 directly: never fall back to the older center-crop frame loop.
        # It uses per-scene face tracking and full-width GENERAL layouts.
        # The pinned Ubuntu FFmpeg lacks -fps_mode used by upstream sparse
        # decoding. Use its full-frame detector pass rather than a failed
        # sparse subprocess followed by the same dense recovery on every job.
        sparse = reframe_v2.SPARSE_TRAJECTORY
        reframe_v2.SPARSE_TRAJECTORY = False
        camera = main.SmoothedCameraman
        analysis = reframe_v2._analyze_trajectory
        commands = reframe_v2.dedupe_sendcmd_lines
        main.SmoothedCameraman = _face_safe_camera(camera)
        reframe_v2._analyze_trajectory = _smooth_analysis(analysis)
        reframe_v2.dedupe_sendcmd_lines = frame_aligned_commands
        try:
            reframe_v2.render(str(source), str(output), 9 / 16, watermark=False)
        finally:
            reframe_v2.SPARSE_TRAJECTORY = sparse
            main.SmoothedCameraman = camera
            reframe_v2._analyze_trajectory = analysis
            reframe_v2.dedupe_sendcmd_lines = commands
        if not output.is_file() or output.stat().st_size == 0:
            raise RuntimeError("No reframed output")
        return "scene_aware_auto"
    except Exception as error:
        # Full-frame is an honest safe fallback; log the cause, not a false
        # successful tracking claim. Do not log signed source URLs or secrets.
        print(f"SPAWN framing fallback: {type(error).__name__}; preserving whole frame", flush=True)
        _whole_frame(source, output)
        return "whole_frame_fallback"
    finally:
        for key, value in previous_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        if inserted and core_root in sys.path:
            sys.path.remove(core_root)
