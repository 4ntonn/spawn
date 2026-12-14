"""Admission rules for one isolated OpenShorts job and one source import.

The GPU process may download a single HTTPS object SPAWN already stored.
It must not ingest a video-platform URL, publish anywhere, or load the
OpenShorts commercial cloud/ tree.

URL ingest is a separate CPU function (``importer.py``). It accepts an
owner-supplied public HTTPS link, fetches it with a pinned yt-dlp limited to
the platform extractors below (or a direct file download), and writes one
MP4 to a SPAWN-signed upload URL. It never publishes and never uses cookies.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import math
import os
import re
import unicodedata
from pathlib import Path
from urllib.parse import urlparse, urlsplit

PIN_PATH = Path(__file__).resolve().parents[1] / "OPENSHORTS_PIN"
OPENSHORTS_COMMIT = PIN_PATH.read_text(encoding="utf-8").strip()
MAX_SOURCE_BYTES = 128 * 1024 * 1024
MAX_DURATION_MS = 30 * 60 * 1000
MAX_CLIP_MS = 60_000
MAX_CLIPS = 4
MAX_REQUEST_BYTES = 65_536
MAX_RENDER_REQUEST_BYTES = 262_144
MAX_SUGGESTION_BYTES = 2 * 1024 * 1024
MAX_CAPTION_WORDS = 256
MAX_CAPTION_WORD_TEXT = 64
MAX_CAPTION_TEXT = 240
# Keep aligned with creatorCaptionStyle in the shared Worker/frontend schema.
# A chosen style is a complete snapshot, never a partial patch to render defaults.
DEFAULT_CAPTION_STYLE = {
    "enabled": True, "font": "sans", "font_size": 80,
    "text_color": "#FFFFFF", "highlight_color": "#4CFFA9", "outline_color": "#000000",
    "outline_width": 5, "shadow": 2, "x_pct": 50, "y_pct": 56.25,
    "words_per_group": 3, "uppercase": True, "animation": "pop", "animation_ms": 80,
}
SIGNATURE_SKEW_SECONDS = 300
SUGGESTION_VERSION = "spawn-clip-suggestion-v1"

_JOB_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$")
_HEX64 = re.compile(r"^[a-f0-9]{64}$")
_COMMIT = re.compile(r"^[a-f0-9]{40}$")
# Hosts that mean "download someone else's video" rather than a signed object.
_PLATFORM_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "www.youtube-nocookie.com",
    "tiktok.com",
    "www.tiktok.com",
    "vm.tiktok.com",
    "instagram.com",
    "www.instagram.com",
    "twitter.com",
    "www.twitter.com",
    "x.com",
    "www.x.com",
    "vimeo.com",
    "www.vimeo.com",
    "twitch.tv",
    "www.twitch.tv",
    "clips.twitch.tv",
    "facebook.com",
    "www.facebook.com",
    "fb.watch",
}


class PolicyError(ValueError):
    def __init__(self, code: str):
        super().__init__(code)
        self.code = code


def _unique_object(pairs: list[tuple[str, object]]) -> dict:
    """One key, one value: a repeated key in a request body is rejected,
    not silently resolved to its last value (same rule as edit_plan.py)."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise PolicyError("REQUEST_INVALID")
        result[key] = value
    return result


def assert_core_checkout(root: str | os.PathLike[str]) -> None:
    path = Path(root)
    # A missing or non-directory root has neither marker, so it used to pass
    # and the caller then imported `main` from whatever else was on sys.path.
    # Dangling symlinks named cloud/requirements-billing.txt also report
    # exists() == False, so probe with lexists semantics via is_symlink().
    if not path.is_dir():
        raise PolicyError("OPENSHORTS_CORE_MISSING")
    for marker in ("cloud", "requirements-billing.txt"):
        candidate = path / marker
        if candidate.exists() or candidate.is_symlink():
            raise PolicyError("OPENSHORTS_CLOUD_PRESENT")
    # An empty (or wrong) directory is not a checkout: both callers import
    # the pinned core module `main` from this root, so require it before
    # either path proceeds instead of resolving some other `main`.
    if not (path / "main.py").is_file():
        raise PolicyError("OPENSHORTS_CORE_MISSING")


def canonical_message(timestamp: str, method: str, path: str, body: bytes) -> bytes:
    return f"{timestamp}.{method.upper()}.{path}.".encode("utf-8") + body


def sign_request(secret: str, timestamp: str, method: str, path: str, body: bytes) -> str:
    return hmac.new(
        secret.encode("utf-8"),
        canonical_message(timestamp, method, path, body),
        hashlib.sha256,
    ).hexdigest()


def verify_request(
    secret: str,
    timestamp: str | None,
    signature: str | None,
    method: str,
    path: str,
    body: bytes,
    now: float,
) -> bool:
    # Header values are attacker-controlled. str.isdigit() also accepts unicode
    # digits such as '²' that int() cannot parse, and compare_digest() rejects
    # non-ASCII str operands with TypeError. Validate the wire form first so a
    # malformed header is a clean rejection, not a 500 in the API worker.
    if (
        not secret
        or not timestamp
        or not signature
        or not timestamp.isascii()
        or not timestamp.isdigit()
    ):
        return False
    try:
        signed_at = int(timestamp)
    except ValueError:
        return False
    if abs(signed_at - int(now)) > SIGNATURE_SKEW_SECONDS:
        return False
    candidate = signature.strip().lower()
    if not candidate.isascii():
        return False
    expected = sign_request(secret, timestamp, method, path, body)
    return hmac.compare_digest(expected, candidate)


def _parse_url(url: str, code: str):
    try:
        # A JSON "\ud800" escape decodes to a lone surrogate, which httpx
        # cannot encode into the request line (UnicodeEncodeError).
        url.encode("utf-8")
        return urlparse(url)
    except ValueError as error:
        raise PolicyError(code) from error


_PLATFORM_APEX_DOMAINS = (
    "youtube.com",
    "youtu.be",
    "youtube-nocookie.com",
    "tiktok.com",
    "instagram.com",
    "twitter.com",
    "x.com",
    "vimeo.com",
    "twitch.tv",
    "facebook.com",
    "fb.watch",
)


def assert_direct_source_url(url: str) -> None:
    if not isinstance(url, str) or not url or any(ord(char) <= 0x20 or ord(char) == 0x7F for char in url):
        raise PolicyError("URL_INGEST_DISABLED")
    parsed = _parse_url(url, "URL_INGEST_DISABLED")
    host = (parsed.hostname or "").lower()
    if host.endswith("."):
        host = host[:-1]
    try:
        port = parsed.port
    except ValueError as error:
        raise PolicyError("URL_INGEST_DISABLED") from error
    if (
        parsed.scheme != "https"
        or parsed.username
        or parsed.password
        or "@" in parsed.netloc
        or port not in (None, 443)
        or not host
        or host in _PLATFORM_HOSTS
        or host in _IMPORT_PLATFORMS
        or any(host == domain or host.endswith(f".{domain}") for domain in _PLATFORM_APEX_DOMAINS)
    ):
        raise PolicyError("URL_INGEST_DISABLED")
    try:
        assert_public_import_host(host)
    except PolicyError as error:
        raise PolicyError("URL_INGEST_DISABLED") from error


MAX_IMPORT_URL_LENGTH = 2048
# Raw download cap in private scratch before the file is fitted to MAX_SOURCE_BYTES.
MAX_IMPORT_DOWNLOAD_BYTES = 1024 * 1024 * 1024
_IMPORT_JOB_ID = re.compile(r"^srcimport_[A-Za-z0-9_-]{1,150}$")
# Host -> yt-dlp extractor names (matched case-insensitively and in full).
# No generic extractor: any other host is treated as a direct file download.
_IMPORT_PLATFORMS: dict[str, tuple[str, tuple[str, ...]]] = {}
for _host in ("youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"):
    _IMPORT_PLATFORMS[_host] = ("youtube", ("youtube",))
for _host in ("twitch.tv", "www.twitch.tv", "m.twitch.tv"):
    _IMPORT_PLATFORMS[_host] = ("twitch", ("twitch:vod", "twitch:clips"))
_IMPORT_PLATFORMS["clips.twitch.tv"] = ("twitch", ("twitch:clips",))
for _host in ("x.com", "www.x.com", "twitter.com", "www.twitter.com", "mobile.twitter.com", "mobile.x.com"):
    _IMPORT_PLATFORMS[_host] = ("x", ("twitter",))
for _host in ("vimeo.com", "www.vimeo.com", "player.vimeo.com"):
    _IMPORT_PLATFORMS[_host] = ("vimeo", ("vimeo",))
for _host in ("tiktok.com", "www.tiktok.com", "m.tiktok.com"):
    _IMPORT_PLATFORMS[_host] = ("tiktok", ("tiktok",))
_IMPORT_PLATFORMS["vm.tiktok.com"] = ("tiktok", ("vm.tiktok", "tiktok"))
_IMPORT_PLATFORMS["vt.tiktok.com"] = ("tiktok", ("vm.tiktok", "tiktok"))
# .example/.invalid/.test (RFC 2606/6761), .onion (RFC 7686) and .alt
# (RFC 9476) are special-use names that can never name a public host, the
# same refusal connectors/check-connector.mjs applies to https hosts.
_BLOCKED_SUFFIXES = (
    ".localhost", ".local", ".internal", ".lan", ".home", ".corp",
    ".intranet", ".arpa", ".example", ".invalid", ".test", ".onion", ".alt",
)
_HOST_LABEL = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        pass
    # Integer, hex and short dotted forms that resolvers treat as IPv4.
    return bool(re.fullmatch(r"(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+)){0,3}", host))


def assert_public_import_host(host: str) -> None:
    """Refuse hosts that name this machine, a private network, or a bare IP address."""
    if (
        not host
        or len(host) > 253
        or host in ("localhost", "metadata", "metadata.google.internal")
        or host.endswith(_BLOCKED_SUFFIXES)
        or _is_ip_literal(host)
        or "." not in host
        or not all(_HOST_LABEL.fullmatch(label) for label in host.split("."))
    ):
        raise PolicyError("IMPORT_URL_PRIVATE")


def assert_public_addresses(addresses: list[str]) -> None:
    """Every resolved address must be globally routable. One private answer refuses the host."""
    if not addresses:
        raise PolicyError("IMPORT_FETCH_FAILED")
    for raw in addresses:
        try:
            address = ipaddress.ip_address(raw.split("%", 1)[0])
        except ValueError as error:
            raise PolicyError("IMPORT_URL_PRIVATE") from error
        mapped = getattr(address, "ipv4_mapped", None)
        if mapped is not None:
            address = mapped
        # An ISATAP interface identifier (0000:5efe:a.b.c.d or 0200:5efe:a.b.c.d (u=1), RFC 5214)
        # embeds an IPv4 address in the low 32 bits under any unicast
        # prefix, so ipaddress reports e.g. 2001:4860::5efe:7f00:1 as
        # global even though it names 127.0.0.1 through an ISATAP router.
        # Judge the embedded address with the same public ranges as a
        # plain IPv4 answer; an embedded public address stays accepted.
        # (The prefix forms -- mapped above, NAT64, translated,
        # compatible, 6to4, Teredo -- are already private or reserved
        # to ipaddress, so they need no unwrapping here.)
        if isinstance(address, ipaddress.IPv6Address) and (
            int(address) >> 32
        ) & 0xFDFF_FFFF == 0x0000_5EFE:
            embedded = ipaddress.IPv4Address(int(address) & 0xFFFF_FFFF)
            if (
                not embedded.is_global
                or embedded.is_multicast
                or embedded.is_reserved
                or embedded.is_loopback
                or embedded.is_link_local
                or embedded.is_private
                or embedded.is_unspecified
            ):
                raise PolicyError("IMPORT_URL_PRIVATE")
        if (
            not address.is_global
            or address.is_multicast
            or address.is_reserved
            or address.is_loopback
            or address.is_link_local
            # Deprecated site-local fec0::/10 is neither private nor
            # link-local to ipaddress (it even reports is_global), yet it
            # names a local site, never a public import host.
            or getattr(address, "is_site_local", False)
            # Documentation 3fff::/20 (RFC 9637) likewise reports
            # is_global and neither private nor reserved in ipaddress.
            or (
                isinstance(address, ipaddress.IPv6Address)
                and int(address) >> 108 == 0x3FFF0
            )
            # Deprecated 6to4 relay anycast 192.88.99.0/24 (RFC 7526)
            # likewise reports is_global and neither private nor reserved
            # in ipaddress, yet the prefix must not be reassigned and
            # never names a public import host. The mapped form reaches
            # here already unwrapped above, so ::ffff:192.88.99.1 is
            # refused by the same check.
            or (
                isinstance(address, ipaddress.IPv4Address)
                and int(address) >> 8 == 0xC05863
            )
            or address.is_private
            or address.is_unspecified
        ):
            raise PolicyError("IMPORT_URL_PRIVATE")


def classify_import_url(url: str) -> tuple[str, str, tuple[str, ...]]:
    """Return (kind, platform, extractors). kind is "platform" or "direct"."""
    if not isinstance(url, str) or not url or len(url) > MAX_IMPORT_URL_LENGTH:
        raise PolicyError("IMPORT_URL_INVALID")
    if any(ord(char) <= 0x20 or ord(char) == 0x7F for char in url):
        raise PolicyError("IMPORT_URL_INVALID")
    parsed = _parse_url(url, "IMPORT_URL_INVALID")
    if parsed.scheme != "https":
        raise PolicyError("IMPORT_URL_INVALID")
    if parsed.username or parsed.password or "@" in parsed.netloc:
        raise PolicyError("IMPORT_URL_INVALID")
    try:
        port = parsed.port
    except ValueError as error:
        raise PolicyError("IMPORT_URL_INVALID") from error
    if port not in (None, 443):
        raise PolicyError("IMPORT_URL_INVALID")
    host = (parsed.hostname or "").lower()
    if host.endswith("."):
        host = host[:-1]
    assert_public_import_host(host)
    platform = _IMPORT_PLATFORMS.get(host)
    if platform:
        return "platform", platform[0], platform[1]
    return "direct", "direct", ()


_UNRESERVED = frozenset(
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
)
_PERCENT_ESCAPE = re.compile(r"%([0-9A-Fa-f]{2})")


def _object_url_key(url: str) -> tuple[str, str, int | None, str]:
    """The object a signed URL names, ignoring how it was signed.

    A presigned GET and a presigned PUT for one object never share a
    string: the signature covers the method, so the query differs even
    when both name the same object. Whole-URL comparison therefore let a
    PUT land on the source object (or on another clip) whenever it was
    signed separately, which is how signed URLs always arrive. Host case,
    a trailing root dot, the default port, percent-encoded unreserved
    characters and dot segments are likewise spellings of one object, so
    the key folds them; the query and fragment, which carry the
    authorization rather than the object identity, are dropped. The same
    holds for a percent-encoded reserved character or UTF-8 sequence
    versus its literal spelling ("a%2Bb" / "a+b", "caf%C3%A9" / "café"):
    the HTTP client sends the encoded form either way, so each segment
    is decoded to bytes and re-encoded canonically. An encoded slash
    folds too: S3/R2 keys are flat names and percent-encoding is URL
    representation, so "a%2Fb" and "a/b" name the same key "a/b" (a key
    holding the literal characters "%2F" arrives as "%252F" and stays
    distinct). Decoded segments are therefore split on "/" before the
    dot-segment handling, exactly like literal separators.
    """
    parsed = _parse_url(url, "REQUEST_INVALID")
    host = (parsed.hostname or "").lower().removesuffix(".")
    try:
        port = parsed.port
    except ValueError:
        port = None
    if port == 443:
        port = None

    def decode_segment(segment: str) -> bytes:
        decoded = bytearray()
        index = 0
        while index < len(segment):
            escape = _PERCENT_ESCAPE.match(segment, index)
            if escape:
                decoded.append(int(escape.group(1), 16))
                index = escape.end()
            else:
                decoded.extend(segment[index].encode("utf-8"))
                index += 1
        return bytes(decoded)

    def encode_segment(decoded: bytes) -> str:
        return "".join(
            chr(byte) if chr(byte) in _UNRESERVED else f"%{byte:02X}"
            for byte in decoded
        )

    segments: list[str] = []
    # urlparse() splits a ";params" suffix off the final segment into
    # .params, dropping a trailing bare ";" entirely (params is "").
    # That suffix is part of the object name ("Café;take01.mov" is not
    # "Caf%C3%A9;take02.mov", and "file;" is not "file"), so take the
    # path from urlsplit(), which retains the complete final segment,
    # or distinct objects fold onto one key and a valid render is
    # refused. Host/port/scheme validation above still uses _parse_url.
    full_path = urlsplit(url).path or "/"
    raw_segments = full_path.split("/")
    last_was_dot_segment = False
    for segment in raw_segments:
        for decoded in decode_segment(segment).split(b"/"):
            last_was_dot_segment = decoded in (b".", b"..")
            if decoded == b".":
                continue
            if decoded == b"..":
                if segments:
                    segments.pop()
                continue
            segments.append(encode_segment(decoded))
    path = "/".join(segments)
    # A trailing dot segment (literal or percent-encoded) names the
    # directory itself, like a trailing slash: "/bucket/." and
    # "/bucket/%2e" are "/bucket/", not "/bucket".
    if last_was_dot_segment and not path.endswith("/"):
        path += "/"
    if not path.startswith("/"):
        path = "/" + path
    return (parsed.scheme.lower(), host, port, path)


def parse_import_request(raw: bytes) -> dict:
    """An import names one public link and one signed upload URL. Nothing is published."""
    if len(raw) > MAX_REQUEST_BYTES:
        raise PolicyError("REQUEST_TOO_LARGE")
    try:
        payload = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeError, ValueError, RecursionError) as error:
        raise PolicyError("REQUEST_INVALID") from error
    if not isinstance(payload, dict) or set(payload) != {
        "job_id",
        "source_url",
        "put_url",
        "max_bytes",
        "max_duration_ms",
    }:
        raise PolicyError("REQUEST_INVALID")
    job_id = payload.get("job_id")
    if not isinstance(job_id, str) or not _IMPORT_JOB_ID.fullmatch(job_id):
        raise PolicyError("REQUEST_INVALID")
    put = payload.get("put_url")
    if not isinstance(put, str):
        raise PolicyError("REQUEST_INVALID")
    assert_direct_source_url(put)
    classify_import_url(payload.get("source_url"))
    # A PUT back onto the direct source URL overwrites the object being
    # imported; duplicate write targets are refused within a job below.
    if _object_url_key(put) == _object_url_key(payload.get("source_url")):
        raise PolicyError("REQUEST_INVALID")
    size = payload.get("max_bytes")
    duration = payload.get("max_duration_ms")
    if (
        not isinstance(size, int)
        or isinstance(size, bool)
        or not isinstance(duration, int)
        or isinstance(duration, bool)
        or not 1 <= size <= MAX_SOURCE_BYTES
        or not 1 <= duration <= MAX_DURATION_MS
    ):
        raise PolicyError("REQUEST_INVALID")
    return payload


def parse_job_request(raw: bytes) -> dict:
    if len(raw) > MAX_REQUEST_BYTES:
        raise PolicyError("REQUEST_TOO_LARGE")
    try:
        payload = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeError, ValueError, RecursionError) as error:
        raise PolicyError("REQUEST_INVALID") from error
    if not isinstance(payload, dict):
        raise PolicyError("REQUEST_INVALID")
    job_id = payload.get("job_id")
    if not isinstance(job_id, str) or not _JOB_ID.fullmatch(job_id):
        raise PolicyError("REQUEST_INVALID")
    for field in ("source_get_url", "suggestion_put_url"):
        value = payload.get(field)
        if not isinstance(value, str):
            raise PolicyError("REQUEST_INVALID")
        assert_direct_source_url(value)
    render = payload.get("render_clips")
    urls = payload.get("clip_put_urls")
    if render is not False and render is not True:
        raise PolicyError("REQUEST_INVALID")
    if not isinstance(urls, list) or any(not isinstance(item, str) for item in urls):
        raise PolicyError("REQUEST_INVALID")
    for item in urls:
        assert_direct_source_url(item)
    max_clips = payload.get("max_clips")
    if type(max_clips) is not int or not 1 <= max_clips <= MAX_CLIPS:
        raise PolicyError("REQUEST_INVALID")
    if render and len(urls) != max_clips:
        raise PolicyError("REQUEST_INVALID")
    if not render and urls:
        raise PolicyError("REQUEST_INVALID")
    if payload.get("aspect") not in ("9:16", "16:9"):
        raise PolicyError("REQUEST_INVALID")
    sha = payload.get("source_sha256")
    if not isinstance(sha, str) or not _HEX64.fullmatch(sha):
        raise PolicyError("REQUEST_INVALID")
    size = payload.get("source_bytes")
    duration = payload.get("duration_ms")
    if (
        type(size) is not int
        or type(duration) is not int
        or not 1 <= size <= MAX_SOURCE_BYTES
        or not 1 <= duration <= MAX_DURATION_MS
    ):
        raise PolicyError("REQUEST_INVALID")
    commit = payload.get("openshorts_commit")
    if commit != OPENSHORTS_COMMIT or not isinstance(commit, str) or not _COMMIT.fullmatch(commit):
        raise PolicyError("REQUEST_INVALID")
    if payload.get("analysis_protocol") not in (None, "spawn.clip-transcript.v2"):
        raise PolicyError("ANALYSIS_PROTOCOL_UNSUPPORTED")
    if payload.get("analysis_protocol") and render:
        raise PolicyError("ANALYSIS_RENDER_UNSUPPORTED")
    # Every signed URL in the job names a different object: a suggestion or
    # clip PUT reusing the source GET URL (or each other's) overwrites the
    # object another role is still reading or writing.
    role_urls = [_object_url_key(url) for url in
                 (payload["source_get_url"], payload["suggestion_put_url"], *urls)]
    if len(set(role_urls)) != len(role_urls):
        raise PolicyError("REQUEST_INVALID")
    return payload


def refuse_publish_environment(env: dict[str, str] | None = None) -> None:
    current = env if env is not None else dict(os.environ)
    billing = current.get("BILLING_ENABLED", "")
    if billing not in ("", "0", "false"):
        raise PolicyError("BILLING_DISABLED")
    for name in ("UPLOAD_POST_API_KEY", "FAL_KEY", "ELEVENLABS_API_KEY"):
        if current.get(name):
            raise PolicyError("SOCIAL_PUBLISH_DISABLED")


def _split_long_segments(segments: list[dict], duration_ms: int):
    """Yield transcript segments, splitting any one segment longer than
    MAX_CLIP_MS into consecutive chunks of at most that length.

    A chunk keeps the segment's text: word-level timing is unknown, so no
    chunk can claim only part of it. Without this, _window caps the first
    window at MAX_CLIP_MS and the flush resets start, silently dropping the
    rest of a long single segment.

    Validation mirrors the main loop's skip rules and runs BEFORE chunking:
    a corrupt or out-of-range segment is one skip, not millions of chunks
    the loop then throws away (a corrupt end_ms of 10**12 would yield
    ~17 million), and a segment running past duration_ms is skipped whole,
    as it was before splitting, instead of yielding an in-range first chunk.
    """
    for segment in segments:
        if not isinstance(segment, dict):
            yield segment
            continue
        try:
            seg_start = int(segment.get("start_ms"))
            seg_end = int(segment.get("end_ms"))
        except (TypeError, ValueError, OverflowError):
            yield segment
            continue
        if (
            seg_end <= seg_start
            or seg_start < 0
            or seg_end > duration_ms
            or not str(segment.get("text") or "").strip()
        ):
            continue
        if seg_end - seg_start <= MAX_CLIP_MS:
            yield segment
            continue
        cursor = seg_start
        while seg_end - cursor > MAX_CLIP_MS:
            yield {**segment, "start_ms": cursor, "end_ms": cursor + MAX_CLIP_MS}
            cursor += MAX_CLIP_MS
        yield {**segment, "start_ms": cursor, "end_ms": seg_end}


def windows_from_transcript(
    segments: list[dict],
    duration_ms: int,
    max_clips: int,
) -> list[dict]:
    """Group speech into reviewable ranges when no moment-picker model is configured.

    This is not a virality score. OpenShorts still supplies the transcript.
    """
    clips: list[dict] = []
    start = None
    last_end = None
    texts: list[str] = []
    # Transcript segments can overlap (a segment may start before the
    # previous one ends), so a segment can straddle a flush boundary:
    # its start lies inside the clip just suggested while its speech
    # runs past it. Track how far suggested clips already cover so the
    # next window starts there instead of re-suggesting covered speech
    # in an overlapping clip.
    covered_until = 0
    def append_usable(window_start: int, speech_end: int) -> None:
        nonlocal covered_until
        clip = _window(window_start, speech_end, texts, duration_ms)
        if clip["out_ms"] - clip["in_ms"] >= 1000:
            clips.append(clip)
            covered_until = clip["out_ms"]

    for segment in _split_long_segments(segments, duration_ms):
        # A transcript can carry a null/string entry among valid segments.
        # Skip it instead of aborting planning with AttributeError.
        if not isinstance(segment, dict):
            continue
        try:
            seg_start = int(segment.get("start_ms"))
            seg_end = int(segment.get("end_ms"))
        except (TypeError, ValueError, OverflowError):
            # Non-finite numeric values (Infinity/NaN) raise OverflowError or
            # ValueError here; one malformed segment must not abort planning.
            continue
        text = str(segment.get("text") or "").strip()
        if seg_end <= seg_start or seg_start < 0 or seg_end > duration_ms or not text:
            continue
        if seg_end <= covered_until:
            # The segment's speech lies entirely inside a clip already
            # suggested; suggesting it again would only duplicate it.
            continue
        if start is None:
            start = max(seg_start, covered_until)
        if seg_end - start > 45_000 and last_end is not None:
            # End at the last speech, not at the next segment's start:
            # the gap between bursts is silence, not a moment worth clipping.
            append_usable(start, last_end)
            texts = []
            start = max(seg_start, covered_until)
            last_end = None
            if len(clips) >= max_clips:
                break
        texts.append(text)
        last_end = seg_end if last_end is None else max(last_end, seg_end)
        if last_end - start >= 15_000:
            append_usable(start, last_end)
            texts = []
            start = None
            last_end = None
            if len(clips) >= max_clips:
                break
    if start is not None and last_end is not None and len(clips) < max_clips:
        append_usable(start, last_end)
    return clips[:max_clips]


def truncate_caption_text(text: str, limit: int = MAX_CAPTION_TEXT) -> str:
    """Truncate caption text to ``limit`` UTF-16 code units.

    Render admission (validate_captions and the edit manifest) caps caption
    text at MAX_CAPTION_TEXT UTF-16 units, matching the shared schema's
    string length. Slicing by code points instead let astral characters
    (two units each) overflow that cap, and suggestion captions built from
    a full transcript segment were not capped at all, so a suggestion could
    carry caption text its own render request would reject. Stop before
    the character that would cross the limit, so a surrogate pair is
    never split.
    """
    units = 0
    for index, char in enumerate(text):
        units += 2 if ord(char) > 0xFFFF else 1
        if units > limit:
            return text[:index]
    return text


def _window(start: int, end: int, texts: list[str], duration_ms: int) -> dict:
    end = min(end, duration_ms, start + MAX_CLIP_MS)
    caption = truncate_caption_text(" ".join(texts).strip())
    return {
        "in_ms": start,
        "out_ms": end,
        "captions": [{"start_ms": start, "end_ms": end, "text": caption}] if caption else [],
        "title": None,
    }


def _is_local_host(host: str) -> bool:
    """Whether a URL host names this machine, in any spelling resolvers accept.

    ipaddress covers canonical forms but rejects the inet_aton shorthand
    (127.1, 0x7f000001, a bare integer) that getaddrinfo still resolves to
    loopback, so those are parsed by hand below.
    """
    host = host.removesuffix(".")
    # RFC 6761: *.localhost names resolve to loopback.
    if host == "localhost" or host.endswith(".localhost"):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        pass
    else:
        mapped = getattr(address, "ipv4_mapped", None)
        if mapped is not None:
            address = mapped
        return address.is_loopback or address.is_unspecified
    parts = host.split(".")
    if len(parts) > 4:
        return False
    values = []
    for part in parts:
        lowered = part.lower()
        if lowered.startswith("0x"):
            digits, base, alphabet = part[2:], 16, "0123456789abcdefABCDEF"
        elif len(part) > 1 and part.startswith("0"):
            digits, base, alphabet = part, 8, "01234567"
        else:
            digits, base, alphabet = part, 10, "0123456789"
        if not digits or any(char not in alphabet for char in digits):
            return False
        values.append(int(digits, base))
    if any(value > 255 for value in values[:-1]):
        return False
    if values[-1] >= 256 ** (5 - len(values)):
        return False
    first_octet = values[0] if len(values) > 1 else values[0] >> 24
    return first_octet == 127 or all(value == 0 for value in values)


def moment_picker(env: dict[str, str] | None = None) -> tuple[str, bool]:
    current = env if env is not None else dict(os.environ)
    if current.get("GEMINI_API_KEY"):
        return "gemini", True
    base = current.get("LLM_BASE_URL", "")
    if base:
        # urlparse silently strips raw tab/CR/LF and accepts a raw space
        # in the host, but a raw space is never valid unencoded in a URL
        # and the HTTP client rejects the original value, so it cannot be
        # the picker.
        if any(char in base for char in " \t\r\n"):
            return "transcript_windows_no_llm", False
        try:
            parsed = urlparse(base)
            host = (parsed.hostname or "").lower()
            # Reading .port validates it: urlparse accepts an out-of-range
            # or non-numeric port until the attribute is touched.
            parsed.port
        except ValueError:
            return "transcript_windows_no_llm", False
        # The moment picker talks to an OpenAI-compatible server, which
        # needs an http(s) base URL with a host. A scheme-less, non-http
        # or host-less value cannot be that picker, so fall back like an
        # unparseable base instead of recording local_llm (and an
        # audio_left_infra verdict) for it.
        if parsed.scheme not in ("http", "https") or not host:
            return "transcript_windows_no_llm", False
        # Loopback has more spellings than 127.0.0.1 and ::1: the whole
        # 127.0.0.0/8 range, IPv4-mapped IPv6, unspecified addresses,
        # inet_aton shorthand such as 127.1, and localhost. with a trailing
        # root dot all stay on this machine, so audio sent to them does not
        # leave the infra.
        leaves = not _is_local_host(host)
        return "local_llm", leaves
    return "transcript_windows_no_llm", False


def parse_render_request(raw: bytes) -> dict:
    """A render names the clips SPAWN already chose. It does not pick moments or publish."""
    if len(raw) > MAX_RENDER_REQUEST_BYTES:
        raise PolicyError("REQUEST_TOO_LARGE")
    try:
        payload = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
    except (UnicodeError, ValueError, RecursionError) as error:
        raise PolicyError("REQUEST_INVALID") from error
    if not isinstance(payload, dict):
        raise PolicyError("REQUEST_INVALID")
    job_id = payload.get("job_id")
    if not isinstance(job_id, str) or not _JOB_ID.fullmatch(job_id):
        raise PolicyError("REQUEST_INVALID")
    source = payload.get("source_get_url")
    if not isinstance(source, str):
        raise PolicyError("REQUEST_INVALID")
    assert_direct_source_url(source)
    sha = payload.get("source_sha256")
    size = payload.get("source_bytes")
    duration = payload.get("duration_ms")
    if (
        type(sha) is not str
        or not _HEX64.fullmatch(sha)
        or type(size) is not int
        or type(duration) is not int
        or not 1 <= size <= MAX_SOURCE_BYTES
        or not 1 <= duration <= MAX_DURATION_MS
        or payload.get("openshorts_commit") != OPENSHORTS_COMMIT
    ):
        raise PolicyError("REQUEST_INVALID")
    clips = payload.get("clips")
    if not isinstance(clips, list) or not 1 <= len(clips) <= MAX_CLIPS:
        raise PolicyError("REQUEST_INVALID")
    # A clip PUT reusing the source GET URL overwrites the source object.
    put_urls = {_object_url_key(source)}
    for clip in clips:
        if not isinstance(clip, dict):
            raise PolicyError("REQUEST_INVALID")
        put = clip.get("put_url")
        if not isinstance(put, str):
            raise PolicyError("REQUEST_INVALID")
        assert_direct_source_url(put)
        if _object_url_key(put) in put_urls:
            raise PolicyError("REQUEST_INVALID")
        put_urls.add(_object_url_key(put))
        start = clip.get("in_ms")
        end = clip.get("out_ms")
        if (
            type(start) is not int
            or type(end) is not int
            or start < 0
            or end - start < 1000
            or end - start > MAX_CLIP_MS
            or end > duration
            or clip.get("aspect") != "9:16"
        ):
            raise PolicyError("REQUEST_INVALID")
        if "edit_manifest" in clip:
            from spawn_clipper.edit_plan import compiled_render_clip

            clip.update(compiled_render_clip(clip, source_sha256=sha, source_duration_ms=duration, wire=True))
            continue
        if clip.get("framing", "manual") not in ("auto", "contain", "manual"):
            raise PolicyError("REQUEST_INVALID")
        if "crop" in clip and clip["crop"] is not None:
            validate_crop(clip["crop"])
        if "captions" in clip and clip["captions"] is not None:
            validate_captions(clip["captions"], end - start)
        if "caption_words" in clip:
            validate_caption_words(clip["caption_words"], end - start)
        if "caption_style" in clip:
            clip["caption_style"] = validate_caption_style(clip["caption_style"])
    return payload


def validate_crop(crop: object) -> None:
    """Normalized vertical crop rectangle used by the render worker."""
    if not isinstance(crop, dict) or set(crop) != {"x", "y", "width", "height"}:
        raise PolicyError("REQUEST_INVALID")
    for key in ("x", "y", "width", "height"):
        value = crop[key]
        # Range first: math.isfinite(10**500) raises OverflowError, and a
        # huge JSON integer must be a clean REQUEST_INVALID, not a 500.
        if type(value) not in (int, float) or not 0 <= value <= 1 or not math.isfinite(value):
            raise PolicyError("REQUEST_INVALID")
    if not (
        0 <= crop["x"] <= 1
        and 0 <= crop["y"] <= 1
        and 0 < crop["width"] <= 1
        and 0 < crop["height"] <= 1
        and crop["x"] + crop["width"] <= 1 + 1e-6
        and crop["y"] + crop["height"] <= 1 + 1e-6
    ):
        raise PolicyError("REQUEST_INVALID")


def _utf8_text(text: str) -> bool:
    # json.loads turns a "\ud800" escape into a lone surrogate, which the
    # renderer cannot write to its UTF-8 subtitle file.
    try:
        text.encode("utf-8")
    except UnicodeEncodeError:
        return False
    return True


def has_visible_text(text: str) -> bool:
    """True when some character renders as more than blank space.

    strip() removes none of the zero-width format characters (category Cf:
    U+200B, U+2060, U+FEFF, joiners, tag characters, ...), the variation
    selectors, or the blank fillers outside Cf (U+2800 Braille blank,
    U+115F/U+1160/U+3164/U+FFA0 Hangul fillers, U+17B4/U+17B5, U+034F,
    U+180B-U+180D/U+180F), so text made only of those passes a non-empty
    check yet displays as nothing. They stay allowed inside visible text
    (word-break hints, joiners in real scripts); only a value with no
    visible character at all is refused.
    """
    return any(
        not char.isspace()
        and unicodedata.category(char) != "Cf"
        and char not in "\u034f\u115f\u1160\u17b4\u17b5\u180b\u180c\u180d\u180f\u2800\u3164\uffa0"
        and not 0xFE00 <= ord(char) <= 0xFE0F
        and not 0xE0100 <= ord(char) <= 0xE01EF
        for char in text
    )


def _caption_text_invalid(text: str) -> bool:
    # Caption text is burned into the render; a bidi override can make the
    # displayed caption read differently from the reviewed request. The ASS
    # literal collapses tab/newline/CR, so those stay allowed.
    return any((ord(char) < 0x20 and char not in "\t\n\r")
               or 0x7F <= ord(char) <= 0x9F
               or 0x202A <= ord(char) <= 0x202E
               or 0x2066 <= ord(char) <= 0x2069 for char in text)


def validate_captions(captions: object, duration_ms: int) -> None:
    """Sentence-level caption rows consumed by the ASS generator."""
    if not isinstance(captions, list) or len(captions) > 32:
        raise PolicyError("REQUEST_INVALID")
    for caption in captions:
        if not isinstance(caption, dict) or set(caption) != {"from_ms", "to_ms", "text"}:
            raise PolicyError("REQUEST_INVALID")
        text = caption["text"]
        # The ASS generator truncates sentence text to 240 UTF-16 units
        # (as do the Creator schema and the edit manifest), so admitting
        # longer text silently dropped its tail instead of rejecting it.
        if not isinstance(text, str) or not _utf8_text(text) or _caption_text_invalid(text) or not has_visible_text(text) or len(text.encode("utf-16-le")) // 2 > MAX_CAPTION_TEXT:
            raise PolicyError("REQUEST_INVALID")
        start = caption["from_ms"]
        end = caption["to_ms"]
        # Caption times are relative to the clip, like caption words and edit
        # cues; the Creator schema rejects rows past the clip bounds, and the
        # ASS generator would otherwise silently clamp or drop them.
        if type(start) is not int or type(end) is not int or start < 0 or end < 0 or start >= end or end > duration_ms:
            raise PolicyError("REQUEST_INVALID")


def validate_caption_style(style: object) -> dict:
    """No arbitrary font paths, ASS fragments, CSS, or unbounded layout values."""
    if not isinstance(style, dict) or set(style) != set(DEFAULT_CAPTION_STYLE):
        raise PolicyError("REQUEST_INVALID")
    for key in ("enabled", "uppercase"):
        if type(style[key]) is not bool:
            raise PolicyError("REQUEST_INVALID")
    for key, allowed in (("font", ("sans", "condensed", "mono")),
                         ("animation", ("none", "pop", "fade", "rise"))):
        if style[key] not in allowed:
            raise PolicyError("REQUEST_INVALID")
    for key, low, high in (("font_size", 40, 112), ("outline_width", 0, 10),
                           ("shadow", 0, 6), ("words_per_group", 1, 4),
                           ("animation_ms", 80, 400)):
        if type(style[key]) is not int or not low <= style[key] <= high:
            raise PolicyError("REQUEST_INVALID")
    for key in ("x_pct", "y_pct"):
        if type(style[key]) not in (int, float) or not 10 <= style[key] <= 90 or not math.isfinite(style[key]):
            raise PolicyError("REQUEST_INVALID")
    normalized = dict(style)
    for key in ("text_color", "highlight_color", "outline_color"):
        if not isinstance(style[key], str) or not re.fullmatch(r"#[0-9A-Fa-f]{6}", style[key]):
            raise PolicyError("REQUEST_INVALID")
        normalized[key] = style[key].upper()
    return normalized


def caption_word_text_units(text: str) -> int:
    """Caption-word length in UTF-16 code units.

    The edit-manifest reader (edit_plan._cues) and transcript normalization
    (transcript._text_units) already cap word text this way, matching the
    shared schema's string length; counting code points here let a word of
    33 astral characters (66 units) pass legacy admission while the manifest
    path rejected the same word.
    """
    try:
        return len(text.encode("utf-16-le")) // 2
    except UnicodeEncodeError:
        return MAX_CAPTION_WORD_TEXT + 1


def validate_caption_words(words: object, duration_ms: int) -> None:
    """Word intervals are relative to the selected clip and cannot overlap."""
    if not isinstance(words, list) or not 1 <= len(words) <= MAX_CAPTION_WORDS:
        raise PolicyError("REQUEST_INVALID")
    previous_end = 0
    for word in words:
        if not isinstance(word, dict) or set(word) != {"from_ms", "to_ms", "text"}:
            raise PolicyError("REQUEST_INVALID")
        start, end, text = word["from_ms"], word["to_ms"], word["text"]
        if (
            type(start) is not int
            or type(end) is not int
            or not previous_end <= start < end <= duration_ms
            or not isinstance(text, str)
            or not _utf8_text(text)
            or _caption_text_invalid(text)
            or not has_visible_text(text)
            or caption_word_text_units(text) > MAX_CAPTION_WORD_TEXT
        ):
            raise PolicyError("REQUEST_INVALID")
        previous_end = end


def suggestion_document(
    job: dict,
    transcript: dict,
    clips: list[dict],
    *,
    moment: str,
    audio_left_infra: bool,
    frame: dict | None,
) -> dict:
    return {
        "version": "spawn-clip-suggestion-v2" if job.get("analysis_protocol") else SUGGESTION_VERSION,
        **({"source_sha256": job["source_sha256"]} if job.get("analysis_protocol") else {}),
        "job_id": job["job_id"],
        "openshorts_commit": OPENSHORTS_COMMIT,
        "moment_picker": moment,
        "audio_left_infra": audio_left_infra,
        "render_clips": bool(job.get("render_clips")),
        "duration_ms": job["duration_ms"],
        "frame": frame,
        "transcript": transcript,
        "clips": clips,
    }
