"""Fetch one owner-supplied public video link into a SPAWN-signed upload URL.

Runs only in the CPU import container. Each call uses its own scratch
directory that is deleted before it returns. The output is always one MP4
(H.264/AAC, faststart) no larger than ``max_bytes`` and no longer than
``max_duration_ms``. Nothing is published and no cookies or accounts are used.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import math
import os
import shutil
import socket
import subprocess
import tempfile
import threading
from decimal import ROUND_CEILING, Decimal, InvalidOperation, localcontext
from pathlib import Path
from urllib.parse import urljoin, urlparse

import httpx

from spawn_clipper.policy import (
    MAX_IMPORT_DOWNLOAD_BYTES,
    PolicyError,
    assert_direct_source_url,
    assert_public_addresses,
    assert_public_import_host,
    classify_import_url,
    refuse_publish_environment,
)

MAX_REDIRECTS = 5
AUDIO_KBPS = 64
MIN_VIDEO_KBPS = 120
# Leave room for MP4 container overhead when fitting a bitrate to the byte cap.
SIZE_HEADROOM = 0.9
_MP4_BRANDS = {b"isom", b"iso2", b"iso3", b"iso4", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"dash", b"M4V "}
# Prefer small H.264/AAC renditions so most talks fit without re-encoding.
# The cap is on the short side, matching _fit: a portrait rendition is capped
# by width, so a 9:16 Short is fetched at 480x854 instead of the 240x426 that
# a height<=480 cap alone would pick. Portrait tiers come first at each size
# so a portrait source never falls through to the height-capped tier.
YTDLP_FORMAT = (
    "bv*[aspect_ratio<1][width<=480][vcodec^=avc1]+ba[acodec^=mp4a]/"
    "b[aspect_ratio<1][width<=480][vcodec^=avc1]/"
    "bv*[height<=480][vcodec^=avc1]+ba[acodec^=mp4a]/"
    "b[height<=480][vcodec^=avc1]/"
    "bv*[aspect_ratio<1][width<=480]+ba/b[aspect_ratio<1][width<=480]/"
    "bv*[height<=480]+ba/b[height<=480]/"
    "bv*[aspect_ratio<1][width<=720]+ba/b[aspect_ratio<1][width<=720]/"
    "bv*[height<=720]+ba/b[height<=720]/"
    "wv*+wa/w"
)


def run_import(job: dict) -> dict:
    refuse_publish_environment()
    kind, _platform, extractors = classify_import_url(job["source_url"])
    assert_direct_source_url(job["put_url"])
    work = tempfile.mkdtemp(prefix=f"spawn-import-{job['job_id']}-")
    try:
        root = Path(work)
        if kind == "platform":
            fetched = _fetch_platform(job["source_url"], extractors, root, int(job["max_duration_ms"]))
        else:
            fetched = _fetch_direct(job["source_url"], root / "download")
        output = _fit(fetched, root, int(job["max_bytes"]), int(job["max_duration_ms"]))
        probe = _probe(output)
        duration_ms = _duration_ms(probe)
        size = output.stat().st_size
        if duration_ms < 1000:
            raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
        if duration_ms > int(job["max_duration_ms"]):
            raise PolicyError("IMPORT_TOO_LONG")
        if not 1 <= size <= int(job["max_bytes"]):
            raise PolicyError("IMPORT_TOO_LARGE")
        _assert_mp4_header(output)
        digest = _sha256(output)
        _put_file(job["put_url"], output, size)
        return {
            "sha256": digest,
            "bytes": size,
            "duration_ms": duration_ms,
            "mime_type": "video/mp4",
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def resolve_public(host: str) -> list[str]:
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except OSError as error:
        raise PolicyError("IMPORT_FETCH_FAILED") from error
    # Keep the resolver's order without duplicates. getaddrinfo returns the
    # RFC 6724 destination preference (for example, IPv6 answers last on a
    # host with no IPv6 route), and pinned_target connects to the first one.
    addresses = list(dict.fromkeys(info[4][0] for info in infos))
    assert_public_addresses(addresses)
    return addresses


_getaddrinfo_guard_lock = threading.Lock()
_getaddrinfo_guard_depth = 0
_getaddrinfo_saved = None


@contextlib.contextmanager
def _public_dns_guard():
    """Refuse non-public DNS answers for the duration of a platform fetch.

    yt-dlp resolves hosts and follows redirects inside its own HTTP stack,
    so the check-then-pin used for direct downloads cannot be applied to it.
    While this guard is active, every ``socket.getaddrinfo`` answer is run
    through the same public-address policy at connect time: a rebinding
    answer or a redirect hop to a private address is refused when the
    connection is attempted, not only when the format URLs were checked.
    The patch is process-wide (yt-dlp downloads fragments on threads) and
    refcounted, so overlapping fetches restore the original resolver once.
    Fetches yt-dlp makes through libcurl (TLS impersonation) resolve outside
    Python and are not covered; the entry host is still pre-resolved.
    """
    global _getaddrinfo_guard_depth, _getaddrinfo_saved
    with _getaddrinfo_guard_lock:
        if _getaddrinfo_guard_depth == 0:
            _getaddrinfo_saved = socket.getaddrinfo
            saved = _getaddrinfo_saved

            def guarded(host, port, family=0, type=0, proto=0, flags=0):
                infos = saved(host, port, family, type, proto, flags)
                assert_public_addresses([info[4][0] for info in infos])
                return infos

            socket.getaddrinfo = guarded
        _getaddrinfo_guard_depth += 1
    try:
        yield
    finally:
        with _getaddrinfo_guard_lock:
            _getaddrinfo_guard_depth -= 1
            if _getaddrinfo_guard_depth == 0:
                socket.getaddrinfo = _getaddrinfo_saved
                _getaddrinfo_saved = None


def pinned_target(url: str) -> tuple[str, str]:
    """Resolve a URL's host once and return (IP-target URL, host).

    Callers connect to the returned IP literal while sending the original
    host as Host/SNI, so the address that was checked is the address that
    is used — no DNS-rebinding window between check and connect.
    """
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower().rstrip(".")
    address = resolve_public(host)[0]
    target = parsed._replace(netloc=f"[{address}]" if ":" in address else address).geturl()
    return target, host


def _fetch_direct(url: str, dest: Path) -> Path:
    """Download a direct file. Every hop is re-checked and pinned to the address that was checked."""
    current = url
    for _hop in range(MAX_REDIRECTS + 1):
        kind, _platform, _extractors = classify_import_url(current)
        if kind != "direct":
            # A redirect onto a platform host must not smuggle that page
            # through the direct path: platform links are only fetched via
            # _fetch_platform, with its extractor allowlist and live/duration
            # checks. Direct CDN redirects still classify as "direct".
            raise PolicyError("IMPORT_URL_UNSUPPORTED")
        target, host = pinned_target(current)
        with httpx.Client(follow_redirects=False, timeout=httpx.Timeout(30.0, read=120.0), trust_env=False) as client:
            request = client.build_request(
                "GET",
                target,
                headers={"host": host, "user-agent": "spawn-source-import/1", "accept": "video/*,*/*;q=0.5", "accept-encoding": "identity"},
                extensions={"sni_hostname": host},
            )
            response = None
            try:
                response = client.send(request, stream=True)
                if response.status_code in (301, 302, 303, 307, 308):
                    location = response.headers.get("location")
                    if not location:
                        raise PolicyError("IMPORT_FETCH_FAILED")
                    try:
                        current = urljoin(current, location)
                    except ValueError as error:
                        raise PolicyError("IMPORT_URL_INVALID") from error
                    continue
                if response.status_code != 200:
                    raise PolicyError("IMPORT_FETCH_FAILED")
                # httpx decodes Content-Encoding before yielding chunks,
                # and its decoder materializes a whole raw chunk's
                # expansion before the byte cap below can run: a small
                # gzip body from this owner-supplied URL could expand
                # far past MAX_IMPORT_DOWNLOAD_BYTES in memory first.
                # Video is stored unencoded, so ask for identity above
                # and refuse an encoded body unread.
                encoding = response.headers.get("content-encoding")
                if isinstance(encoding, str) and encoding.strip().lower() not in ("", "identity"):
                    raise PolicyError("IMPORT_FETCH_FAILED")
                declared = response.headers.get("content-length")
                if declared and declared.isascii() and declared.isdigit():
                    stripped = declared.lstrip("0") or "0"
                    if len(stripped) > len(str(MAX_IMPORT_DOWNLOAD_BYTES)) or int(stripped) > MAX_IMPORT_DOWNLOAD_BYTES:
                        raise PolicyError("IMPORT_TOO_LARGE")
                count = 0
                with dest.open("wb") as handle:
                    for chunk in response.iter_bytes(65_536):
                        count += len(chunk)
                        if count > MAX_IMPORT_DOWNLOAD_BYTES:
                            raise PolicyError("IMPORT_TOO_LARGE")
                        handle.write(chunk)
                if count == 0:
                    raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
                return dest
            except httpx.HTTPError as error:
                raise PolicyError("IMPORT_FETCH_FAILED") from error
            finally:
                if response is not None:
                    response.close()
    raise PolicyError("IMPORT_FETCH_FAILED")


def _platform_error(message: str) -> PolicyError:
    text = message.lower()
    if any(
        marker in text
        for marker in (
            "sign in",
            "log in",
            "login",
            "confirm you",
            "not a bot",
            "private video",
            "members-only",
            "age-restricted",
            "confirm your age",
            "cookies",
            "429",
            "403",
            "geo",
            "not available in your country",
            "tls fingerprint",
        )
    ):
        return PolicyError("IMPORT_PLATFORM_REFUSED")
    if "unsupported url" in text:
        return PolicyError("IMPORT_URL_UNSUPPORTED")
    return PolicyError("IMPORT_FETCH_FAILED")


def check_platform_info(info: dict, max_duration_ms: int) -> None:
    if not isinstance(info, dict) or info.get("_type") in ("playlist", "multi_video", "url", "url_transparent"):
        raise PolicyError("IMPORT_URL_UNSUPPORTED")
    if info.get("is_live") or info.get("live_status") in ("is_live", "is_upcoming", "post_live"):
        raise PolicyError("IMPORT_LIVE_UNSUPPORTED")
    duration = info.get("duration")
    if duration is not None:
        if isinstance(duration, bool) or not isinstance(duration, (int, float)) or duration < 0:
            raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
        try:
            finite = math.isfinite(duration)
        except OverflowError:
            # A positive int too large for float is certainly over the cap;
            # isfinite would otherwise leak OverflowError to the caller.
            raise PolicyError("IMPORT_TOO_LONG") from None
        if not finite:
            raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
        # Compare as a decimal: 2.007 * 1000 is 2007.0000000000002 in binary float.
        decimal_duration = Decimal(str(duration))
        with localcontext() as context:
            context.prec = max(28, len(decimal_duration.as_tuple().digits) + 4)
            over_cap = decimal_duration * 1000 > max_duration_ms
        if over_cap:
            raise PolicyError("IMPORT_TOO_LONG")


def _validate_platform_media_url(media: object) -> str:
    if not isinstance(media, str) or not media or any(ord(char) <= 0x20 or ord(char) == 0x7F for char in media):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    try:
        parsed = urlparse(media)
        port = parsed.port
    except ValueError as error:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error
    if parsed.scheme != "https" or parsed.username or parsed.password or "@" in parsed.netloc or port not in (None, 443):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    host = (parsed.hostname or "").lower()
    if host.endswith("."):
        host = host[:-1]
    assert_public_import_host(host)
    return host


def _validate_platform_format_urls(chosen: dict, resolved_hosts: set[str] | None = None) -> None:
    # A fragmented format names one media host in its URL, manifest, base
    # and every fragment (thousands for a long HLS/DASH rendition). Resolve
    # each distinct host once per fetch instead of once per URL: the answer
    # is a public/private verdict on the host, and the connect-time DNS
    # guard still re-checks every actual resolution yt-dlp makes.
    seen = resolved_hosts if resolved_hosts is not None else set()

    def resolve_once(media: object) -> None:
        host = _validate_platform_media_url(media)
        if host not in seen:
            resolve_public(host)
            seen.add(host)

    resolve_once(chosen.get("url"))
    for field in ("manifest_url", "fragment_base_url"):
        value = chosen.get(field)
        if value is not None:
            resolve_once(value)
    fragments = chosen.get("fragments")
    if fragments is None:
        return
    if not isinstance(fragments, list):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    base = chosen.get("fragment_base_url")
    for fragment in fragments:
        if not isinstance(fragment, dict):
            raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
        if fragment.get("url") is not None:
            resolve_once(fragment.get("url"))
        path = fragment.get("path")
        if path is not None:
            if not isinstance(path, str):
                raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
            if isinstance(base, str):
                try:
                    joined = urljoin(base, path)
                except ValueError as error:
                    raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error
                resolve_once(joined)
            else:
                resolve_once(path)


def _fetch_platform(url: str, extractors: tuple[str, ...], root: Path, max_duration_ms: int) -> Path:
    import re

    import yt_dlp

    class _Quiet:
        def debug(self, _msg):
            pass

        def warning(self, _msg):
            pass

        def error(self, _msg):
            pass

    options = {
        "allowed_extractors": [re.escape(name) for name in extractors],
        "noplaylist": True,
        "playlist_items": "1",
        "format": YTDLP_FORMAT,
        "merge_output_format": "mp4",
        "outtmpl": {"default": str(root / "download.%(ext)s")},
        "paths": {"home": str(root), "temp": str(root)},
        "max_filesize": MAX_IMPORT_DOWNLOAD_BYTES,
        "noprogress": True,
        "quiet": True,
        "no_warnings": True,
        "logger": _Quiet(),
        "cachedir": False,
        "cookiefile": None,
        # README: no proxies. yt-dlp otherwise falls back to the
        # HTTP(S)_PROXY / ALL_PROXY environment variables, and a proxied
        # fetch resolves media hosts at the proxy, outside
        # _public_dns_guard; "" is yt-dlp's documented direct mode,
        # matching trust_env=False on the httpx paths.
        "proxy": "",
        "external_downloader": {},
        "socket_timeout": 30,
        "retries": 2,
        "fragment_retries": 3,
        "concurrent_fragment_downloads": 4,
        "overwrites": True,
        "writesubtitles": False,
        "writethumbnail": False,
        "writeinfojson": False,
        "check_formats": False,
    }
    # The entry host is resolved and checked before yt-dlp sees the URL, and
    # the guard keeps checking every later resolution (redirect hops,
    # manifests, fragments) at connect time.
    resolve_public((urlparse(url).hostname or "").lower().rstrip("."))
    try:
        with _public_dns_guard(), yt_dlp.YoutubeDL(options) as ydl:
            # Resolves short links with the same extractor list and picks formats. Nothing is downloaded yet.
            info = ydl.extract_info(url, download=False)
            check_platform_info(info, max_duration_ms)
            raw_formats = info.get("requested_formats")
            if raw_formats is not None and not isinstance(raw_formats, list):
                raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
            resolved_hosts: set[str] = set()
            for chosen in raw_formats or [info]:
                if not isinstance(chosen, dict):
                    raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
                _validate_platform_format_urls(chosen, resolved_hosts)
            ydl.process_info(info)
    except PolicyError:
        raise
    except yt_dlp.utils.DownloadError as error:
        raise _platform_error(str(error)) from error
    except Exception as error:  # yt-dlp raises many extractor-specific types
        raise _platform_error(str(error)) from error
    files = [path for path in root.iterdir() if path.name.startswith("download.") and path.is_file() and not path.name.endswith((".part", ".ytdl"))]
    if len(files) != 1:
        raise PolicyError("IMPORT_FETCH_FAILED")
    if files[0].stat().st_size > MAX_IMPORT_DOWNLOAD_BYTES:
        raise PolicyError("IMPORT_TOO_LARGE")
    return files[0]


def _probe(
    path: Path,
    entries: str = "format=duration:stream=index,codec_type,codec_name,profile,pix_fmt:stream_disposition=attached_pic",
) -> dict:
    try:
        # Ask only for the fields _duration_ms/_streams/_fit read. The full
        # -show_format/-show_streams dump carries every metadata tag -- a
        # comment tag can approach the 1 GiB download cap -- and every
        # stream field, all buffered by the capture and duplicated by
        # json.loads. Discard stderr like the ffmpeg encodes do: it is
        # never read, so a source that makes ffprobe emit errors for the
        # whole probe must not buffer them in the worker.
        completed = subprocess.run(
            ["ffprobe", "-v", "error", "-print_format", "json",
             "-show_entries", entries,
             "-protocol_whitelist", "file,pipe", str(path)],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=120,
        )
        return json.loads(completed.stdout.decode("utf-8"))
    except (subprocess.SubprocessError, ValueError, UnicodeError) as error:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error


def _duration_ms(probe: dict) -> int:
    if not isinstance(probe, dict):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    fmt = probe.get("format")
    if not isinstance(fmt, dict):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    raw = fmt.get("duration")
    if isinstance(raw, bool):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    try:
        seconds = float(raw)
    except (TypeError, ValueError, OverflowError) as error:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error
    if not math.isfinite(seconds) or seconds <= 0:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    if not math.isfinite(seconds * 1000):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    # Ceil, never round down: callers compare this value against
    # max_duration_ms, and rounding let a 60.0004s output pass a 60s cap
    # as 60000ms (check_platform_info already compares the exact duration).
    # Take the ceiling of the decimal ffprobe reported, not of the binary
    # float: float("2.007000") * 1000 is 2007.0000000000002, whose ceiling
    # refuses a file sitting exactly on a 2007ms cap. The float parse
    # above still bounds the value (non-finite and absurd durations are
    # refused there); the localcontext keeps the scaling exact however
    # many digits the probe string carries.
    # A duration under half a millisecond is still refused, as before: it
    # rounded to 0 and would reach video_bitrate_kbps' division by it.
    try:
        decimal_seconds = Decimal(str(raw))
    except InvalidOperation as error:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error
    with localcontext() as context:
        context.prec = max(28, len(decimal_seconds.as_tuple().digits) + 4)
        scaled = decimal_seconds * 1000
    if scaled < Decimal("0.5"):
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    return int(scaled.to_integral_value(rounding=ROUND_CEILING))


def _streams(probe: dict) -> tuple[dict | None, dict | None]:
    if not isinstance(probe, dict):
        return None, None
    raw_streams = probe.get("streams")
    if not isinstance(raw_streams, list):
        return None, None
    streams = [s for s in raw_streams if isinstance(s, dict)]
    video = next(
        (
            s
            for s in streams
            if s.get("codec_type") == "video"
            and not (isinstance(s.get("disposition"), dict) and s["disposition"].get("attached_pic"))
        ),
        None,
    )
    audio = next((s for s in streams if s.get("codec_type") == "audio"), None)
    return video, audio


def video_bitrate_kbps(max_bytes: int, duration_ms: int, has_audio: bool) -> int:
    total = math.floor(max_bytes * 8 * SIZE_HEADROOM / (duration_ms / 1000) / 1000)
    video = total - (AUDIO_KBPS if has_audio else 0)
    if video < MIN_VIDEO_KBPS:
        raise PolicyError("IMPORT_TOO_LARGE")
    return min(video, 2500)


def _ffmpeg(args: list[str]) -> None:
    # Inputs are downloaded files, never URLs. Restrict nested protocols so a
    # playlist/manifest cannot make ffmpeg fetch network segments (SSRF).
    # Local file reads stay allowed (`file` is required for the local input
    # paths themselves), so a detected playlist can still reference other
    # local media files; that residual is accepted, not blocked here.
    guarded = list(args)
    at = guarded.index("-i") if "-i" in guarded else 0
    guarded[at:at] = ["-protocol_whitelist", "file,pipe"]
    try:
        # The captured output was discarded; a crafted source can make
        # ffmpeg emit errors for the whole encode, and capture_output
        # would buffer all of it in memory. Discard it instead.
        subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-y", *guarded], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=35 * 60)
    except subprocess.SubprocessError as error:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED") from error


def _assert_decoded_audio_within_cap(source: Path, root: Path, audio_map: str, limit: str, max_duration_ms: int) -> None:
    """Refuse when the decoded audio itself runs past the cap.

    The re-encode below trims the audio to the cap to absorb AAC
    final-frame padding, but the container headers ffprobe reported may
    lie: a short video with audio samples far past the cap would be
    silently shortened and accepted instead of refused. Decode the audio
    on its own first, bounded by the same limit as every other pass, and
    probe what ffmpeg actually processed. ``aresample=async=1:first_pts=0``
    pads a leading offset or gap with silence, so the probed duration is
    the audio's end time, not just its sample span. Allow one 1024-sample
    AAC frame at the encoded sample rate past the cap: that is the
    final-frame padding the trim exists to absorb, not real audio.
    """
    checked = root / "audio-check.mp4"
    _ffmpeg(
        [
            "-i", str(source), "-t", limit, "-map", audio_map,
            "-af", "aresample=async=1:first_pts=0",
            "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-ac", "2",
            "-map_metadata", "-1", "-movflags", "+faststart", "-f", "mp4", str(checked),
        ]
    )
    probe = _probe(checked, "format=duration:stream=sample_rate")
    fmt = probe.get("format") if isinstance(probe, dict) else None
    if not isinstance(fmt, dict) or fmt.get("duration") is None:
        # No decoded samples at all, so the trim discards nothing. Any
        # samples past the limit would have produced a capped duration
        # above, because the async resample pads up to them.
        return
    streams = probe.get("streams") if isinstance(probe, dict) else None
    raw_rate = streams[0].get("sample_rate") if isinstance(streams, list) and streams and isinstance(streams[0], dict) else None
    try:
        sample_rate = int(raw_rate) if not isinstance(raw_rate, bool) else 0
    except (TypeError, ValueError):
        sample_rate = 0
    if sample_rate <= 0:
        sample_rate = 44_100
    padding_ms = -(-1024 * 1000 // sample_rate)
    if _duration_ms(probe) > max_duration_ms + padding_ms:
        raise PolicyError("IMPORT_TOO_LONG")


def _fit(source: Path, root: Path, max_bytes: int, max_duration_ms: int) -> Path:
    """Remux when the streams already fit; otherwise re-encode to a bitrate that fits the cap."""
    # ffprobe reports the container headers' duration, but ffmpeg copies
    # and encodes every sample: headers claiming one second on a file
    # whose samples run far past the cap would otherwise drive a
    # full-length encode at a short clip's bitrate before run_import's
    # final probe refused it. Cap every ffmpeg pass at one second past
    # the limit (a source at the limit is never truncated) and probe
    # each output, whose headers ffmpeg writes from the samples it
    # actually processed, so an over-cap source is refused here.
    limit = f"{(max_duration_ms + 1000) / 1000:.3f}"
    probe = _probe(source)
    fmt = probe.get("format") if isinstance(probe, dict) else None
    if isinstance(fmt, dict) and fmt.get("duration") is None:
        # A WebM written while recording (browser MediaRecorder, live capture)
        # has no Duration element and no index, so ffprobe reports none. A
        # stream copy into a seekable Matroska file writes both; probe that.
        indexed = root / "indexed.mkv"
        _ffmpeg(["-i", str(source), "-t", limit, "-map", "0:V", "-map", "0:a?", "-c", "copy", "-f", "matroska", str(indexed)])
        source = indexed
        probe = _probe(source)
    duration_ms = _duration_ms(probe)
    if duration_ms > max_duration_ms:
        raise PolicyError("IMPORT_TOO_LONG")
    video, audio = _streams(probe)
    if not video:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")
    video_index = video.get("index")
    video_map = f"0:{video_index}" if type(video_index) is int and video_index >= 0 else "0:V:0"
    audio_index = audio.get("index") if audio else None
    audio_map = f"0:{audio_index}" if type(audio_index) is int and audio_index >= 0 else "0:a:0"
    maps = ["-map", video_map] + (["-map", audio_map] if audio else [])
    common = ["-map_metadata", "-1", "-dn", "-sn", "-movflags", "+faststart", "-f", "mp4"]
    copied = root / "copy.mp4"
    # A 10-bit (High 10) or 4:2:2/4:4:4 H.264 stream is still "h264", but
    # browsers and phones do not decode it. Only 8-bit 4:2:0 is copied as is;
    # anything else takes the re-encode below, which pins yuv420p. The
    # profile must be checked too: a lossless encode keeps yuv420p while
    # switching to High 4:4:4 Predictive, which is just as undecodable.
    if (
        video.get("codec_name") == "h264"
        and video.get("profile") in ("Constrained Baseline", "Baseline", "Main", "High")
        and video.get("pix_fmt") in ("yuv420p", "yuvj420p")
        and (not audio or audio.get("codec_name") == "aac")
        and source.stat().st_size <= max_bytes
    ):
        _ffmpeg(["-i", str(source), "-t", limit, *maps, "-c", "copy", *common, str(copied)])
        if _duration_ms(_probe(copied)) > max_duration_ms:
            raise PolicyError("IMPORT_TOO_LONG")
        if copied.stat().st_size <= max_bytes:
            return copied
    if audio:
        _assert_decoded_audio_within_cap(source, root, audio_map, limit, max_duration_ms)
    rate = video_bitrate_kbps(max_bytes, duration_ms, bool(audio))
    encoded = root / "encoded.mp4"
    # The header duration above can understate the samples (see the lying
    # header note at the top of _fit), which inflates the first rate: both
    # attempts then overshoot the byte cap even though the rate for the
    # actual duration fits above the minimum. When an oversize output's
    # probed duration is longer than the header claimed, queue one refit
    # at the actual duration's rate; if that encode overshoots the size
    # headroom, queue one 0.8 fallback below it. Attempts stay bounded
    # (rate, 0.8*rate, refit, 0.8*refit) and the rate never rises.
    attempts = [rate, int(rate * 0.8)]
    tried: set[int] = set()
    while attempts and len(tried) < 4:
        attempt = attempts.pop(0)
        if attempt < MIN_VIDEO_KBPS or attempt in tried:
            continue
        tried.add(attempt)
        height = 720 if attempt >= 1500 else 480 if attempt >= 450 else 360
        _ffmpeg(
            [
                "-i", str(source), "-t", limit, *maps,
                # The tier caps the short side, so a portrait recording keeps 720x1280
                # rather than 406x720. libx264 with yuv420p needs even sides: round an
                # odd one down one row, and derive the other with -2. A one-pixel side
                # would round to 0, which scale reads as "keep the odd side" and the
                # encoder then rejects, so floor the capped side at two pixels.
                "-vf", (
                    f"scale=w='if(gte(iw,ih),-2,min({height},max(2,trunc(iw/2)*2)))'"
                    f":h='if(gte(iw,ih),min({height},max(2,trunc(ih/2)*2)),-2)'"
                ),
                "-c:v", "libx264", "-preset", "veryfast", "-profile:v", "main", "-pix_fmt", "yuv420p",
                "-b:v", f"{attempt}k", "-maxrate", f"{int(attempt * 1.2)}k", "-bufsize", f"{attempt * 2}k",
                # The AAC encoder pads its final frame, so a source exactly
                # at the cap re-encodes a few ms over it; trim the audio to
                # the cap rather than refusing an in-limit import. The
                # decoded-audio check above has already established that
                # nothing past the cap but that padding is discarded.
                *(["-af", f"atrim=end={max_duration_ms / 1000:.3f}",
                    "-c:a", "aac", "-b:a", f"{AUDIO_KBPS}k", "-ac", "2"] if audio else []),
                *common, str(encoded),
            ]
        )
        actual_ms = _duration_ms(_probe(encoded))
        if actual_ms > max_duration_ms:
            raise PolicyError("IMPORT_TOO_LONG")
        if encoded.stat().st_size <= max_bytes:
            return encoded
        if actual_ms > duration_ms:
            # Raises IMPORT_TOO_LARGE itself when even the minimum rate
            # cannot fit the actual duration, which is terminal.
            refit = video_bitrate_kbps(max_bytes, actual_ms, bool(audio))
            if refit < attempt and refit not in tried:
                attempts.append(refit)
            elif refit >= attempt:
                # This attempt already ran at (or below) the refit rate
                # and still overshot: the encoder beat the 0.9 size
                # headroom (single-pass libx264, -maxrate 1.2x). Queue
                # the same 0.8 fallback the first rate pair uses rather
                # than giving up while a lower rate fits.
                fallback = int(attempt * 0.8)
                if fallback not in tried and fallback not in attempts:
                    attempts.append(fallback)
    raise PolicyError("IMPORT_TOO_LARGE")


def _assert_mp4_header(path: Path) -> None:
    with path.open("rb") as handle:
        head = handle.read(4096)
    size = int.from_bytes(head[0:4], "big") if len(head) >= 4 else 0
    if len(head) < 16 or head[4:8] != b"ftyp" or not 16 <= size <= 4096 or head[8:12] not in _MP4_BRANDS:
        raise PolicyError("IMPORT_FORMAT_UNSUPPORTED")


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _put_file(url: str, path: Path, size: int) -> None:
    assert_direct_source_url(url)
    try:
        target, host = pinned_target(url)
    except PolicyError as error:
        raise PolicyError("IMPORT_UPLOAD_FAILED") from error

    def body():
        with path.open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                yield chunk

    try:
        with httpx.Client(follow_redirects=False, timeout=httpx.Timeout(30.0, write=600.0, read=120.0), trust_env=False) as client:
            request = client.build_request(
                "PUT",
                target,
                content=body(),
                headers={"content-type": "video/mp4", "content-length": str(size), "host": host},
                extensions={"sni_hostname": host},
            )
            # Only the status is read: without stream=True httpx reads
            # the whole response body into memory to report it, however
            # large the upload endpoint's reply is.
            response = client.send(request, stream=True)
            try:
                status = response.status_code
            finally:
                response.close()
    except httpx.HTTPError as error:
        raise PolicyError("IMPORT_UPLOAD_FAILED") from error
    if status not in (200, 201, 204):
        raise PolicyError("IMPORT_UPLOAD_FAILED")


if __name__ == "__main__":  # Local check: python -m spawn_clipper.importer URL OUTDIR
    import sys

    os.environ.setdefault("BILLING_ENABLED", "0")
    kind, _platform, extractors = classify_import_url(sys.argv[1])
    out = Path(sys.argv[2])
    out.mkdir(parents=True, exist_ok=True)
    fetched = _fetch_platform(sys.argv[1], extractors, out, 30 * 60 * 1000) if kind == "platform" else _fetch_direct(sys.argv[1], out / "download")
    fitted = _fit(fetched, out, 128 * 1024 * 1024, 30 * 60 * 1000)
    _assert_mp4_header(fitted)
    print(json.dumps({"path": str(fitted), "bytes": fitted.stat().st_size, "duration_ms": _duration_ms(_probe(fitted)), "sha256": _sha256(fitted)}))
