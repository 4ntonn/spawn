"""Modal app for SPAWN clip suggestions and owner link imports.

Deploy from this directory. Do not enable billing or social publishing.
GPU jobs still read only SPAWN-signed objects; URL ingest stays blocked there.
Link imports run in a separate CPU function with a pinned yt-dlp limited to
named platform extractors, or a direct file download. Each input uses its own
scratch directory. retries=0 so Modal does not run an uncertain job a second
time. max_containers is the global concurrency cap.
"""

import os
import time

import modal

from spawn_clipper.policy import (
    MAX_RENDER_REQUEST_BYTES,
    MAX_REQUEST_BYTES,
    OPENSHORTS_COMMIT,
    PIN_PATH,
    PolicyError,
    parse_import_request,
    parse_job_request,
    parse_render_request,
    verify_request,
)

APP_NAME = "spawn-clipper"
SECRET_NAME = "spawn-clipper"
DICT_NAME = "spawn-clip-jobs"
CANCELLED_DICT_NAME = "spawn-clip-cancelled-jobs"
IMPORT_DICT_NAME = "spawn-source-imports"
MAX_CONTAINERS = 1
IMPORT_MAX_CONTAINERS = 2
GPU_TIMEOUT_SECONDS = 20 * 60
# SPAWN signs the upload URL for 3600 seconds; the import must finish well inside it.
IMPORT_TIMEOUT_SECONDS = 40 * 60
YT_DLP_VERSION = "2026.10.26"
DENO_VERSION = "2.7.14"
# TLS impersonation for extractors such as Vimeo that refuse plain Python TLS. Not cookies.
CURL_CFFI_VERSION = "0.17.0"
CONTAINER_PIN_PATH = "/root/OPENSHORTS_PIN"

app = modal.App(APP_NAME)

web_image = (
    modal.Image.debian_slim(python_version="3.11")
    .pip_install("fastapi==0.136.1", "httpx==0.28.1")
    .add_local_file(PIN_PATH, CONTAINER_PIN_PATH)
    .add_local_python_source("spawn_clipper")
)

# One shell layer so the commercial cloud/ tree is never committed into the image.
_PIN = OPENSHORTS_COMMIT
gpu_image = (
    modal.Image.from_registry(
        "nvidia/cuda:12.4.1-cudnn-devel-ubuntu22.04",
        add_python="3.11",
    )
    .apt_install(
        "ffmpeg", "git", "ca-certificates", "curl",
        "fonts-dejavu-core=2.37-2build1", "fonts-dejavu-extra=2.37-2build1",
    )
    .run_commands(
        "bash -lc '"
        "set -euo pipefail; "
        "git clone https://github.com/mutonby/openshorts.git /opt/openshorts; "
        f"git -C /opt/openshorts checkout --detach {_PIN}; "
        "rm -rf /opt/openshorts/cloud /opt/openshorts/requirements-billing.txt; "
        "test ! -e /opt/openshorts/cloud; "
        "test ! -e /opt/openshorts/requirements-billing.txt; "
        "grep -q \"MIT License\" /opt/openshorts/LICENSE'"
    )
    .run_commands("python -m pip install -r /opt/openshorts/requirements.txt")
    .run_commands(
        "python -c \"from PIL import ImageFont; "
        "[ImageFont.truetype('/usr/share/fonts/truetype/dejavu/' + name, 80) for name in "
        "('DejaVuSans-Bold.ttf', 'DejaVuSansCondensed-Bold.ttf', 'DejaVuSansMono-Bold.ttf')]\""
    )
    .env(
        {
            "BILLING_ENABLED": "0",
            "ENABLE_URL_INGEST": "0",
            "SOCIAL_PUBLISH": "0",
            "OPENSHORTS_ROOT": "/opt/openshorts",
            "WHISPER_DEVICE": "cuda",
            "WHISPER_COMPUTE": "float16",
            "WHISPER_MODEL": "large-v3-turbo",
            "HF_HOME": "/cache/huggingface",
            "XDG_CACHE_HOME": "/cache",
            "PYTHONPATH": "/opt/openshorts",
        }
    )
    .add_local_file(PIN_PATH, CONTAINER_PIN_PATH)
    .add_local_python_source("spawn_clipper")
)

# CPU only. yt-dlp needs a JavaScript runtime for YouTube (deno, pinned PyPI wheel) and
# curl_cffi for sites that block by TLS fingerprint.
import_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "ca-certificates")
    .pip_install(
        "httpx==0.28.1",
        f"yt-dlp[default,curl-cffi]=={YT_DLP_VERSION}",
        f"curl_cffi=={CURL_CFFI_VERSION}",
        f"deno=={DENO_VERSION}",
    )
    .env({"BILLING_ENABLED": "0", "SOCIAL_PUBLISH": "0"})
    .add_local_file(PIN_PATH, CONTAINER_PIN_PATH)
    .add_local_python_source("spawn_clipper")
)

model_cache = modal.Volume.from_name("spawn-clipper-models", create_if_missing=True)
jobs = modal.Dict.from_name(DICT_NAME, create_if_missing=True)
# Authoritative cancellation record. A modal.Dict has no compare-and-swap,
# so the read guard in the workers and the terminal write are separate
# operations and a cancel can land between them. The cancel endpoint writes
# this record when it acknowledges a cancellation, and every status read
# honours it, so a late worker result can never become the visible
# terminal state of a cancelled job.
cancelled = modal.Dict.from_name(CANCELLED_DICT_NAME, create_if_missing=True)
imports = modal.Dict.from_name(IMPORT_DICT_NAME, create_if_missing=True)


def _cancelled(store, job_id: str) -> bool:
    """True when the job was cancelled while a worker was still running.

    The cancelled record is checked first: it is written by the cancel
    endpoint when it acknowledges the cancellation, so it stays true even
    if a late worker write landed in the row afterwards. The row check is
    kept as a fallback for rows the endpoint already marked.
    """
    if job_id in cancelled:
        return True
    row = store.get(job_id) or {}
    return row.get("state") == "failed" and row.get("error") == "CANCELLED"


@app.function(
    image=gpu_image,
    gpu="T4",
    timeout=GPU_TIMEOUT_SECONDS,
    retries=0,
    max_containers=MAX_CONTAINERS,
    scaledown_window=10,
    volumes={"/cache": model_cache},
    secrets=[modal.Secret.from_name(SECRET_NAME)],
)
def process(payload: dict) -> None:
    job_id = payload["job_id"]
    current = jobs.get(job_id) or {}
    if current.get("state") in ("succeeded", "failed") or _cancelled(jobs, job_id):
        return
    jobs[job_id] = {**current, "state": "running", "error": None}
    if _cancelled(jobs, job_id):
        return
    try:
        from spawn_clipper.runner import run_job

        result = run_job(payload)
        if _cancelled(jobs, job_id):
            # Cancelled while running. The late result must not overwrite
            # the acknowledged cancellation (as process_import already does).
            return
        jobs[job_id] = {
            "state": "succeeded",
            "suggestion_sha256": result["suggestion_sha256"],
            "error": None,
            "openshorts_commit": result["openshorts_commit"],
        }
    except Exception as error:
        code = error.code if isinstance(error, PolicyError) else "CLIP_JOB_FAILED"
        if _cancelled(jobs, job_id):
            raise
        jobs[job_id] = {"state": "failed", "suggestion_sha256": None, "error": code}
        raise


def _record_render(job_id: str, record: dict) -> None:
    """Append one finished clip to the job row.

    The status view is the only progress channel SPAWN polls, so the row
    must grow while the render runs -- not only when every clip finishes.
    The row's state is left untouched: a cancelled or terminal row is never overwritten.
    """
    if _cancelled(jobs, job_id):
        return
    current = jobs.get(job_id) or {}
    if current.get("state") in ("succeeded", "failed"):
        return
    # Modal restarts a preempted input; the restart renders every clip
    # again. Its record replaces the earlier one for the same clip.
    renders = [item for item in current.get("renders") or [] if item.get("index") != record["index"]]
    renders.append(record)
    renders.sort(key=lambda item: item["index"])
    jobs[job_id] = {**current, "renders": renders}


@app.function(
    image=gpu_image,
    gpu="T4",
    timeout=GPU_TIMEOUT_SECONDS,
    retries=0,
    max_containers=MAX_CONTAINERS,
    scaledown_window=10,
    volumes={"/cache": model_cache},
    secrets=[modal.Secret.from_name(SECRET_NAME)],
)
def process_render(payload: dict) -> None:
    job_id = payload["job_id"]
    current = jobs.get(job_id) or {}
    if current.get("state") in ("succeeded", "failed") or _cancelled(jobs, job_id):
        return
    jobs[job_id] = {**current, "state": "running", "error": None}
    if _cancelled(jobs, job_id):
        return
    try:
        from spawn_clipper.runner import render_chosen

        result = render_chosen(
            payload, on_clip=lambda record: _record_render(job_id, record)
        )
        if _cancelled(jobs, job_id):
            # Cancelled while running. The late result must not overwrite
            # the acknowledged cancellation (as process_import already does).
            return
        jobs[job_id] = {
            "state": "succeeded",
            "suggestion_sha256": result["suggestion_sha256"],
            "renders": result["renders"],
            "error": None,
        }
    except Exception as error:
        code = error.code if isinstance(error, PolicyError) else "CLIP_RENDER_FAILED"
        if _cancelled(jobs, job_id):
            raise
        latest = jobs.get(job_id) or {}
        # Keep the clips that already rendered: they exist at their put_urls,
        # and the status view must not report them as never rendered.
        jobs[job_id] = {
            "state": "failed",
            "suggestion_sha256": None,
            "renders": latest.get("renders") or [],
            "error": code,
        }
        raise


@app.function(
    image=import_image,
    cpu=4.0,
    memory=4096,
    timeout=IMPORT_TIMEOUT_SECONDS,
    retries=0,
    max_containers=IMPORT_MAX_CONTAINERS,
    scaledown_window=10,
)
def process_import(payload: dict) -> None:
    job_id = payload["job_id"]
    current = imports.get(job_id) or {}
    if not current or _import_terminal(job_id, current) is not None:
        return
    imports[job_id] = {**current, "state": "running", "error": None}
    # The progress row is not authority. Cancellation may have won since
    # the first read, including before the provider call ID was published.
    if _import_terminal(job_id, imports.get(job_id)) is not None:
        return
    try:
        from spawn_clipper.importer import run_import

        result = run_import(payload)
    except Exception as error:
        code = error.code if isinstance(error, PolicyError) else "IMPORT_FAILED"
        if _import_terminal(job_id, imports.get(job_id)) is not None:
            raise
        _finish_import(job_id, {"state": "failed", "error": code})
        raise
    if _import_terminal(job_id, imports.get(job_id)) is not None:
        return
    _finish_import(job_id, {**result, "state": "succeeded", "error": None})


def _import_terminal(job_id: str, progress: dict | None) -> dict | None:
    # Current worker and cancel writers share one conditional terminal key.
    # Read it *after* progress so status cannot miss completion by reading an
    # older progress record after reading the terminal key.
    terminal = imports.get(f"terminal:{job_id}")
    if terminal is not None:
        return terminal
    # Terminal rows published by the old worker remain readable and final.
    if progress and progress.get("state") in ("succeeded", "failed"):
        return progress
    return None


def _finish_import(job_id: str, terminal: dict) -> bool:
    return imports.put(f"terminal:{job_id}", terminal, skip_if_exists=True)


def _cancel_import(job_id: str) -> tuple[dict, bool]:
    progress = imports.get(job_id)
    terminal = _import_terminal(job_id, progress)
    if terminal is not None:
        return _format_import_view(job_id, terminal), False
    if not progress:
        # Do not turn a concurrent admission into a successful response
        # unless this request actually competed for its terminal state.
        return _format_import_view(job_id, None), False
    won = _finish_import(job_id, {"state": "failed", "error": "CANCELLED"})
    return _import_view(job_id), won


def _request_call_stop(call_id: str) -> None:
    # This may also run from the create route if cancel won before the
    # call ID was published. Both requests stop the same invocation;
    # an already stopped/finished call needs no successful response.
    try:
        modal.FunctionCall.from_id(call_id).cancel()
    except Exception:
        # Provider stop is best-effort; terminal authority is unchanged.
        pass


def _import_view(job_id: str) -> dict:
    progress = imports.get(job_id)
    return _format_import_view(job_id, _import_terminal(job_id, progress) or progress)


def _format_import_view(job_id: str, row: dict | None) -> dict:
    if not row:
        return {"job_id": job_id, "state": "not_found", "error": None}
    view = {"job_id": job_id, "state": row.get("state") or "not_found", "error": row.get("error")}
    if view["state"] == "succeeded":
        view.update(
            sha256=row.get("sha256"),
            bytes=row.get("bytes"),
            duration_ms=row.get("duration_ms"),
            mime_type=row.get("mime_type"),
        )
    return view


async def _read_capped_body(request, limit: int) -> bytes | None:
    """Read a request body up to ``limit`` bytes, or None when it is larger.

    The signature covers the whole body, so it can only be verified after
    the body is read; reading it unbounded first would let an unauthenticated
    caller make this worker materialize an arbitrarily large body before the
    size caps in policy.py ever run. Stream instead and stop as soon as the
    route's cap is exceeded, without consuming the rest. A declared
    Content-Length past the cap is refused without reading at all; the
    streamed count still decides for chunked or understated lengths.
    """
    declared = request.headers.get("content-length")
    if isinstance(declared, str):
        declared = declared.strip()
        # Leading zeros are valid in Content-Length (1*DIGIT) and do not
        # change the value; strip them like the importer does, or a small
        # body declared as e.g. 00000123 is refused as oversize unread.
        # Compare by length first: int() refuses absurdly long digit strings.
        stripped = declared.lstrip("0") or "0"
        if declared.isascii() and declared.isdigit() and (
            len(stripped) > len(str(limit)) or int(stripped) > limit
        ):
            return None
    chunks = []
    total = 0
    stream = request.stream()
    try:
        async for chunk in stream:
            # The byte cap alone never trips on empty chunks, so a stream
            # of them would be read without bound until the worker timeout.
            # More than limit + 1 chunks cannot carry a body within the cap
            # without empty-chunk padding (a cap-sized body in one-byte
            # chunks is limit chunks), so refuse past that count too.
            if len(chunks) > limit:
                return None
            total += len(chunk)
            if total > limit:
                return None
            chunks.append(chunk)
    finally:
        aclose = getattr(stream, "aclose", None)
        if aclose is not None:
            await aclose()
    return b"".join(chunks)


def _secret() -> str:
    secret = os.environ.get("SPAWN_CLIP_MODAL_SECRET", "")
    if not secret:
        raise PolicyError("SECRET_MISSING")
    return secret


def _authorized(request, body: bytes) -> bool:
    return verify_request(
        _secret(),
        request.headers.get("x-spawn-timestamp"),
        request.headers.get("x-spawn-signature"),
        request.method,
        request.url.path,
        body,
        time.time(),
    )


def _view(job_id: str) -> dict:
    row = jobs.get(job_id)
    # The spawned call id shares this dict under "call:<job_id>", and a
    # status read can name that key directly: it is not a job row, so the
    # read is a plain not_found instead of crashing on the call-id string.
    if not isinstance(row, dict):
        row = None
    if not row and job_id not in cancelled:
        return {"job_id": job_id, "state": "not_found", "suggestion_sha256": None, "error": None}
    row = row or {}
    view = {
        "job_id": job_id,
        "state": row.get("state") or "not_found",
        "suggestion_sha256": row.get("suggestion_sha256"),
        "renders": row.get("renders") or [],
        "error": row.get("error"),
    }
    if job_id in cancelled:
        # An acknowledged cancellation is the visible terminal state even
        # if a late worker write landed in the row after the guard read.
        # Clear the late results too, so the status response carries no
        # suggestion hash or render list for a cancelled job.
        view["state"] = "failed"
        view["error"] = "CANCELLED"
        view["suggestion_sha256"] = None
        view["renders"] = []
    return view


def _cancel_job(job_id: str) -> dict | None:
    """Acknowledge a cancellation. Returns the view, or None if not found.

    Writes the cancelled record before the row, so a status read never
    reports a late worker result as the terminal state. A job that already
    finished stays at its terminal state; a cancelled job stays cancelled
    even if a worker already overwrote its row to "succeeded".
    """
    if job_id in cancelled:
        return _view(job_id)
    row = jobs.get(job_id)
    if not isinstance(row, dict):
        # Not a job row (e.g. the "call:<job_id>" call-id entry): there
        # is nothing to cancel, exactly like an unknown job id.
        return None
    if row.get("state") in ("succeeded", "failed"):
        return _view(job_id)
    # Cancellation does not enqueue a replacement GPU input.
    cancelled[job_id] = True
    jobs[job_id] = {**row, "state": "failed", "error": "CANCELLED"}
    return _view(job_id)


def _publish_job_call(job_id: str, call_id: str) -> dict:
    """Record the spawned GPU call beside its row and return the view.

    Kept beside the row, as imports keep theirs, so a fast worker's state
    write is never overwritten here and the cancel route can stop the
    invocation instead of only marking the row while the GPU worker runs
    on to its timeout. Publishing before reading the view closes the
    race with a concurrent cancel: if the cancellation already landed,
    this route stops the call it just spawned; if it lands afterwards,
    the cancel route finds the published call id and stops it there.
    """
    jobs[f"call:{job_id}"] = call_id
    view = _view(job_id)
    if view["state"] == "failed" and view["error"] == "CANCELLED":
        _request_call_stop(call_id)
    return view


@app.function(
    image=web_image,
    timeout=30,
    max_containers=2,
    secrets=[modal.Secret.from_name(SECRET_NAME)],
)
@modal.asgi_app()
def api():
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    web = FastAPI(title="SPAWN clipper", docs_url=None, redoc_url=None, openapi_url=None)

    def status_view(content: dict, status_code: int):
        # A status read is signed in x-spawn-* headers, not Authorization, so
        # RFC 9111 section 3.5 does not stop a shared cache from storing the
        # 200 or 404 and replaying it to a later poll. Never store it.
        return JSONResponse(content, status_code=status_code, headers={"Cache-Control": "no-store"})

    @web.post("/v1/jobs")
    async def create(request: Request):
        body = await _read_capped_body(request, MAX_REQUEST_BYTES)
        if body is None:
            return JSONResponse({"error": "REQUEST_TOO_LARGE"}, status_code=413)
        if not _authorized(request, body):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        try:
            payload = parse_job_request(body)
        except PolicyError as error:
            return JSONResponse({"error": error.code}, status_code=422)
        # Claim the job id atomically: both API containers can receive the same id at once.
        claimed = payload["job_id"] not in cancelled and jobs.put(
            payload["job_id"],
            {
                "state": "queued",
                "suggestion_sha256": None,
                "error": None,
                "openshorts_commit": OPENSHORTS_COMMIT,
            },
            skip_if_exists=True,
        )
        if not claimed:
            # Same SPAWN job id is already queued or finished. Do not start another GPU run.
            return JSONResponse({**_view(payload["job_id"]), "duplicate": True}, status_code=202)
        try:
            call = process.spawn(payload)
        except Exception:
            if not _cancelled(jobs, payload["job_id"]):
                latest = jobs.get(payload["job_id"]) or {}
                if latest.get("state") == "queued":
                    jobs[payload["job_id"]] = {
                        **latest,
                        "state": "failed",
                        "suggestion_sha256": None,
                        "error": "CLIP_SPAWN_FAILED",
                    }
            raise
        return JSONResponse(_publish_job_call(payload["job_id"], call.object_id), status_code=202)

    @web.post("/v1/renders")
    async def render(request: Request):
        body = await _read_capped_body(request, MAX_RENDER_REQUEST_BYTES)
        if body is None:
            return JSONResponse({"error": "REQUEST_TOO_LARGE"}, status_code=413)
        if not _authorized(request, body):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        try:
            payload = parse_render_request(body)
        except PolicyError as error:
            return JSONResponse({"error": error.code}, status_code=422)
        claimed = payload["job_id"] not in cancelled and jobs.put(
            payload["job_id"],
            {"state": "queued", "suggestion_sha256": None, "renders": [], "error": None},
            skip_if_exists=True,
        )
        if not claimed:
            return JSONResponse({**_view(payload["job_id"]), "duplicate": True}, status_code=202)
        try:
            call = process_render.spawn(payload)
        except Exception:
            if not _cancelled(jobs, payload["job_id"]):
                latest = jobs.get(payload["job_id"]) or {}
                if latest.get("state") == "queued":
                    jobs[payload["job_id"]] = {
                        **latest,
                        "state": "failed",
                        "suggestion_sha256": None,
                        "renders": latest.get("renders") or [],
                        "error": "CLIP_SPAWN_FAILED",
                    }
            raise
        return JSONResponse(_publish_job_call(payload["job_id"], call.object_id), status_code=202)

    @web.post("/v1/imports")
    async def create_import(request: Request):
        body = await _read_capped_body(request, MAX_REQUEST_BYTES)
        if body is None:
            return JSONResponse({"error": "REQUEST_TOO_LARGE"}, status_code=413)
        if not _authorized(request, body):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        try:
            payload = parse_import_request(body)
        except PolicyError as error:
            return JSONResponse({"error": error.code}, status_code=422)
        if _import_terminal(payload["job_id"], None) is not None or not imports.put(
            payload["job_id"], {"state": "queued", "error": None}, skip_if_exists=True
        ):
            # Same SPAWN import id. Do not fetch the link a second time.
            return JSONResponse({**_import_view(payload["job_id"]), "duplicate": True}, status_code=202)
        try:
            call = process_import.spawn(payload)
        except Exception:
            _finish_import(payload["job_id"], {"state": "failed", "error": "IMPORT_SPAWN_FAILED"})
            raise
        # Kept beside the row so a fast worker's state write is never overwritten here.
        imports[f"call:{payload['job_id']}"] = call.object_id
        view = _import_view(payload["job_id"])
        if view["state"] == "failed" and view["error"] == "CANCELLED":
            _request_call_stop(call.object_id)
        return JSONResponse(view, status_code=202)

    @web.get("/v1/imports/{job_id}")
    async def import_status(job_id: str, request: Request):
        if not _authorized(request, b""):
            return status_view({"error": "unauthorized"}, 401)
        if not job_id or len(job_id) > 160 or not job_id.startswith("srcimport_"):
            return status_view({"error": "not_found"}, 404)
        view = _import_view(job_id)
        return status_view(view, 200 if view["state"] != "not_found" else 404)

    @web.post("/v1/imports/{job_id}/cancel")
    async def import_cancel(job_id: str, request: Request):
        body = await _read_capped_body(request, MAX_REQUEST_BYTES)
        if body is None:
            return JSONResponse({"error": "REQUEST_TOO_LARGE"}, status_code=413)
        if not _authorized(request, body):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        if not job_id.startswith("srcimport_") or len(job_id) > 160:
            return JSONResponse({"job_id": job_id, "state": "not_found"}, status_code=404)
        view, _won = _cancel_import(job_id)
        if view["state"] == "failed" and view["error"] == "CANCELLED":
            # A repeat cancel retries the best-effort stop, as the job
            # cancel does: the first stop may have failed silently, and
            # the win flag is False once the terminal record exists, so
            # gating on it left a still-running import unstoppable for its timeout.
            call_id = imports.get(f"call:{job_id}")
            if call_id:
                _request_call_stop(call_id)
        if view["state"] == "not_found":
            return JSONResponse({"job_id": job_id, "state": "not_found"}, status_code=404)
        return JSONResponse(view, status_code=200)

    @web.get("/v1/jobs/{job_id}")
    async def status(job_id: str, request: Request):
        if not _authorized(request, b""):
            return status_view({"error": "unauthorized"}, 401)
        if not job_id or len(job_id) > 160:
            return status_view({"error": "not_found"}, 404)
        view = _view(job_id)
        return status_view(view, 200 if view["state"] != "not_found" else 404)

    @web.post("/v1/jobs/{job_id}/cancel")
    async def cancel(job_id: str, request: Request):
        body = await _read_capped_body(request, MAX_REQUEST_BYTES)
        if body is None:
            return JSONResponse({"error": "REQUEST_TOO_LARGE"}, status_code=413)
        if not _authorized(request, body):
            return JSONResponse({"error": "unauthorized"}, status_code=401)
        if not job_id or len(job_id) > 160:
            return JSONResponse({"job_id": job_id, "state": "not_found"}, status_code=404)
        view = _cancel_job(job_id)
        if view is None:
            return JSONResponse({"job_id": job_id, "state": "not_found"}, status_code=404)
        if view["state"] == "failed" and view["error"] == "CANCELLED":
            # Stop the GPU invocation too, as the import cancel does: marking
            # the row alone left the worker running to its timeout, holding
            # the single-container queue and uploading a result nobody wants.
            # A repeat cancel retries the best-effort stop; a finished job's
            # view is not CANCELLED, so its call is never stopped here.
            call_id = jobs.get(f"call:{job_id}")
            if call_id:
                _request_call_stop(call_id)
        return JSONResponse(view, status_code=200)

    return web
