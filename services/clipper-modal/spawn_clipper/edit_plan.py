from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from decimal import Decimal

from spawn_clipper.policy import (
    MAX_CAPTION_WORDS,
    MAX_CAPTION_WORD_TEXT,
    MAX_CLIP_MS,
    MAX_DURATION_MS,
    PolicyError,
    has_visible_text,
    validate_caption_style,
)

EDIT_VERSION = "spawn.clip-edit.v2"
MAX_MANIFEST_BYTES = 64 * 1024
_DIGEST = re.compile(r"^[a-f0-9]{64}$")
_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$")


def _invalid() -> None:
    raise PolicyError("RENDER_EDIT_MANIFEST_INVALID")


def _keys(value: object, required: set[str], optional: set[str] | None = None) -> None:
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - required - (optional or set()):
        _invalid()


def _integer(value: object, low: int, high: int) -> bool:
    return type(value) is int and low <= value <= high


def _strict_equal(left: object, right: object) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return type(left) is type(right) and left == right
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_strict_equal(left[k], right[k]) for k in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_strict_equal(a, b) for a, b in zip(left, right))
    return left == right


def _canonical_number(value: float) -> str:
    # ECMAScript Number::toString, as used by the TypeScript producer of the
    # shared fixture: 1.0 -> "1", 0.00001 stays decimal, 1e-7 -> "1e-7".
    # Python's json would emit "1.0" / "1e-05" for the same plan, giving one
    # plan several manifest hashes.
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    digits_tuple = Decimal(repr(abs(value))).normalize().as_tuple()
    digits = "".join(str(digit) for digit in digits_tuple.digits)
    point = len(digits) + digits_tuple.exponent
    if len(digits) <= point <= 21:
        return sign + digits + "0" * (point - len(digits))
    if 0 < point <= 21:
        return sign + digits[:point] + "." + digits[point:]
    if -6 < point <= 0:
        return sign + "0." + "0" * (-point) + digits
    mantissa = digits if len(digits) == 1 else digits[0] + "." + digits[1:]
    exponent = point - 1
    return f"{sign}{mantissa}e{'+' if exponent >= 0 else '-'}{abs(exponent)}"


def _canonical_string(value: str) -> str:
    out = ['"']
    for char in value:
        code = ord(char)
        if char in '"\\':
            out.append("\\" + char)
        elif char == "\b":
            out.append("\\b")
        elif char == "\f":
            out.append("\\f")
        elif char == "\n":
            out.append("\\n")
        elif char == "\r":
            out.append("\\r")
        elif char == "\t":
            out.append("\\t")
        elif code < 0x20 or 0xD800 <= code <= 0xDFFF:
            out.append(f"\\u{code:04x}")
        else:
            out.append(char)
    out.append('"')
    return "".join(out)


def _canonical_json(value: object) -> str:
    """The one encoding a manifest may use: sorted keys, compact, JS scalars."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return _canonical_string(value)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if not math.isfinite(value):
            _invalid()
        return _canonical_number(value)
    if isinstance(value, list):
        return "[" + ",".join(_canonical_json(item) for item in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value, key=lambda key: key.encode("utf-16-be", "surrogatepass"))
        return "{" + ",".join(
            _canonical_string(key) + ":" + _canonical_json(value[key]) for key in keys
        ) + "}"
    _invalid()
    raise AssertionError("unreachable")


def _unique_object(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            _invalid()
        result[key] = value
    return result


def _cues(values: object, duration: int, words: bool = False) -> None:
    maximum = MAX_CAPTION_WORDS if words else 32
    if not isinstance(values, list) or len(values) > maximum or (words and not values):
        _invalid()
    previous = 0
    for cue in values:
        _keys(cue, {"from_ms", "to_ms", "text"})
        start, end, text = cue["from_ms"], cue["to_ms"], cue["text"]
        if not _integer(start, previous if words else 0, duration) or not _integer(end, start + 1, duration):
            _invalid()
        if not isinstance(text, str) or not text or text != text.strip() or not has_visible_text(text):
            _invalid()
        if any(
            (ord(char) < 0x20 and ord(char) not in (9, 10, 13))
            or 0x7F <= ord(char) <= 0x9F
            or 0x202A <= ord(char) <= 0x202E
            or 0x2066 <= ord(char) <= 0x2069
            for char in text
        ):
            _invalid()
        try:
            if len(text.encode("utf-16-le")) // 2 > (MAX_CAPTION_WORD_TEXT if words else 240):
                _invalid()
        except UnicodeError as error:
            raise PolicyError("RENDER_EDIT_MANIFEST_INVALID") from error
        previous = end
    if not words:
        # Captions are one burned-in track, and the manifest path skips
        # policy.validate_captions, so the overlap refusal the Creator
        # schema and legacy admission apply must happen here too. Words
        # are already sequential above. Adjacent cues and out-of-order
        # non-overlapping listings stay allowed.
        intervals = sorted((cue["from_ms"], cue["to_ms"]) for cue in values)
        if any(next_start < previous_end
               for (_, previous_end), (next_start, _) in zip(intervals, intervals[1:])):
            _invalid()


def read_edit_manifest(envelope: object, *, source_sha256: str | None = None,
                       source_duration_ms: int | None = None) -> dict:
    _keys(envelope, {"version", "canonical_json", "sha256"})
    if envelope["version"] != EDIT_VERSION or not isinstance(envelope["canonical_json"], str):
        _invalid()
    digest = envelope["sha256"]
    if not isinstance(digest, str) or not _DIGEST.fullmatch(digest):
        _invalid()
    try:
        body = envelope["canonical_json"].encode("utf-8")
        if not 1 <= len(body) <= MAX_MANIFEST_BYTES or hashlib.sha256(body).hexdigest() != digest:
            _invalid()
        plan = json.loads(body, object_pairs_hook=_unique_object, parse_constant=lambda _value: _invalid())
        # The field is canonical_json and its sha256 is the manifest identity:
        # a pretty-printed, key-reordered or escape-variant encoding of the
        # same plan must not mint a second identity for it.
        if _canonical_json(plan) != envelope["canonical_json"]:
            _invalid()
    except (UnicodeError, ValueError, TypeError, RecursionError) as error:
        raise PolicyError("RENDER_EDIT_MANIFEST_INVALID") from error
    _keys(plan, {"version", "source_sha256", "source_duration_ms", "evidence_sha256",
                 "reviewed_command_hash", "spans", "duration_ms", "framing", "crop",
                 "captions", "caption_style", "audio", "export_profile"}, {"caption_words"})
    if plan["version"] != EDIT_VERSION or plan["audio"] != "source" or plan["export_profile"] != "spawn.clip-vertical.v1":
        _invalid()
    for key in ("source_sha256", "evidence_sha256"):
        if not isinstance(plan[key], str) or not _DIGEST.fullmatch(plan[key]):
            _invalid()
    if not isinstance(plan["reviewed_command_hash"], str) or not re.fullmatch(r"sha256:[a-f0-9]{64}", plan["reviewed_command_hash"]):
        _invalid()
    if not _integer(plan["source_duration_ms"], 1, MAX_DURATION_MS) or not _integer(plan["duration_ms"], 1000, MAX_CLIP_MS):
        _invalid()
    if source_sha256 is not None and plan["source_sha256"] != source_sha256:
        _invalid()
    if source_duration_ms is not None and plan["source_duration_ms"] != source_duration_ms:
        _invalid()
    if not isinstance(plan["spans"], list) or len(plan["spans"]) != 1:
        raise PolicyError("RENDER_EDIT_OPERATION_UNSUPPORTED")
    span = plan["spans"][0]
    _keys(span, {"occurrence_id", "source_in_ms", "source_out_ms", "rate", "output_in_ms", "output_out_ms"})
    if not isinstance(span["occurrence_id"], str) or not _IDENTIFIER.fullmatch(span["occurrence_id"]):
        _invalid()
    if not _integer(span["source_in_ms"], 0, plan["source_duration_ms"]) or not _integer(span["source_out_ms"], span["source_in_ms"] + 1, plan["source_duration_ms"]):
        _invalid()
    if not _integer(span["rate"], 1, 1) or not _integer(span["output_in_ms"], 0, 0) or not _integer(span["output_out_ms"], plan["duration_ms"], plan["duration_ms"]):
        _invalid()
    if span["source_out_ms"] - span["source_in_ms"] != plan["duration_ms"]:
        _invalid()
    if plan["framing"] not in ("auto", "contain", "manual"):
        _invalid()
    crop = plan["crop"]
    _keys(crop, {"x", "y", "width", "height"})
    if any(type(value) not in (int, float) or not 0 <= value <= 1 for value in crop.values()):
        _invalid()
    if crop["width"] <= 0 or crop["height"] <= 0 or crop["x"] + crop["width"] > 1.000001 or crop["y"] + crop["height"] > 1.000001:
        _invalid()
    try:
        style = validate_caption_style(plan["caption_style"])
    except PolicyError as error:
        raise PolicyError("RENDER_EDIT_MANIFEST_INVALID") from error
    if not _strict_equal(style, plan["caption_style"]):
        _invalid()
    _cues(plan["captions"], plan["duration_ms"])
    if "caption_words" in plan:
        _cues(plan["caption_words"], plan["duration_ms"], True)
        # casefold, not lower: caseless matching must equate "STRASSE" with
        # "straße" and final sigma with sigma, or valid manifests are rejected.
        comparable = lambda text: " ".join(unicodedata.normalize("NFKC", text).casefold().split())
        # Captions may be listed out of order (see _cues); words are sequential.
        # Compare both in time order, not listing order.
        ordered_captions = sorted(plan["captions"], key=lambda cue: (cue["from_ms"], cue["to_ms"]))
        if comparable(" ".join(value["text"] for value in ordered_captions)) != comparable(" ".join(value["text"] for value in plan["caption_words"])):
            _invalid()
        if any(
            not any(
                caption["from_ms"] <= word["from_ms"]
                and word["to_ms"] <= caption["to_ms"]
                for caption in plan["captions"]
            )
            for word in plan["caption_words"]
        ):
            _invalid()
    return plan


def compiled_render_clip(clip: dict, *, source_sha256: str | None = None,
                         source_duration_ms: int | None = None, wire: bool = False) -> dict:
    if not isinstance(clip, dict):
        _invalid()
    if "edit_manifest" not in clip:
        return clip
    optional = {"put_url"} if wire else {"put_url", "framing", "crop", "captions", "caption_words", "caption_style"}
    _keys(clip, {"in_ms", "out_ms", "aspect", "edit_manifest"}, optional)
    plan = read_edit_manifest(clip["edit_manifest"], source_sha256=source_sha256,
                              source_duration_ms=source_duration_ms)
    span = plan["spans"][0]
    if type(clip["in_ms"]) is not int or type(clip["out_ms"]) is not int or clip["in_ms"] != span["source_in_ms"] or clip["out_ms"] != span["source_out_ms"] or clip["aspect"] != "9:16":
        _invalid()
    for key in ("framing", "crop", "captions", "caption_words", "caption_style"):
        if key in clip and (key not in plan or not _strict_equal(clip[key], plan[key])):
            _invalid()
    return {**clip, "in_ms": span["source_in_ms"], "out_ms": span["source_out_ms"],
            "framing": plan["framing"], "crop": plan["crop"], "captions": plan["captions"],
            "caption_style": plan["caption_style"],
            **({"caption_words": plan["caption_words"]} if "caption_words" in plan else {})}
