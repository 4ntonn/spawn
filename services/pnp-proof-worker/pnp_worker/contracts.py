import hashlib
import json
import re
from datetime import datetime, timezone

HASH = re.compile(r"[0-9a-f]{64}\Z")
GIT_HASH = re.compile(r"[0-9a-f]{40}\Z")
MODULE = re.compile(r"(?:Mathlib|PEqualNP)(?:\.[A-Za-z][A-Za-z0-9_]*)*\Z")
PIN_FIELDS = (
    "base_sha", "checker_sha256", "verifier_sha256", "guard_sha256",
    "toolchain_sha256", "lakefile_sha256", "lake_manifest_sha256", "mathlib_sha",
    "image_sha256", "command_profile",
)
SOURCE_PINS = {
    "tools/check-lean.mjs": "checker_sha256",
    "lean/CheckLemma.lean": "verifier_sha256",
    ".github/scripts/outside-guard.mjs": "guard_sha256",
    "lean/lean-toolchain": "toolchain_sha256",
    "lean/lakefile.toml": "lakefile_sha256",
    "lean/lake-manifest.json": "lake_manifest_sha256",
}
# Keep the request pin shape stable. The immutable image/profile additionally
# binds every reviewed build/isolation control, including upstream controls that
# are retained for provenance while this worker uses its own qualified launcher.
CONTROL_SOURCES = (
    *SOURCE_PINS,
    "tools/build.sh", "tools/bin/lake",
    ".github/scripts/lake-locked.sh", ".github/scripts/locked-ns.sh",
    ".github/workflows/authoritative.yml",
    ".github/scripts/install-elan.sh", ".github/scripts/memory-watch.sh",
)
MAX_CANDIDATE_BYTES = 524288
MAX_STATEMENT_BYTES = 262144
MAX_REQUEST_BYTES = 4 * 1024 * 1024
MAX_IMPORTS = 1024
COMMAND_PROFILE = "pequalnp-official-check-v1"
DEFAULT_LIMITS = {
    "cpu_count": 2,
    "memory_bytes": 6979321856,
    "memory_swap_bytes": 19864223744,
    "pids": 256,
    "max_wall_seconds": 2700,
    "queue_seconds": 300,
    "output_bytes": 16 * 1024 * 1024,
    "candidate_bytes": MAX_CANDIDATE_BYTES,
}


class WorkerError(Exception):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def utc_now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def sha256(value):
    if isinstance(value, str):
        value = value.encode("utf-8", errors="strict")
    return hashlib.sha256(value).hexdigest()


def digest(value):
    return sha256(canonical(value))


def exact_keys(value, keys, name):
    if type(value) is not dict or set(value) != set(keys):
        raise WorkerError("invalid_schema", f"{name} has an invalid set of fields.")


def text(value, name, maximum=256):
    if not isinstance(value, str) or not value or len(value) > maximum or any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise WorkerError("invalid_field", f"{name} must be bounded text without control characters.")
    return value


def validate_pins(pins):
    for field in PIN_FIELDS:
        value = pins.get(field)
        if field == "command_profile":
            if value != COMMAND_PROFILE:
                raise WorkerError("unsupported_profile", "Only the pinned official command profile is supported.")
        elif not isinstance(value, str) or not (GIT_HASH if field in ("base_sha", "mathlib_sha") else HASH).fullmatch(value):
            raise WorkerError("invalid_pin", f"{field} has an invalid digest.")


def validate_source_files(files):
    if (type(files) is not dict or set(files) != set(CONTROL_SOURCES)
            or any(not isinstance(value, str) or not HASH.fullmatch(value) for value in files.values())):
        raise WorkerError("invalid_configuration", "The worker profile must bind the complete reviewed source closure.")
    return files


def verify_source_files(measured, expected):
    validate_source_files(expected)
    if type(measured) is not list:
        raise WorkerError("source_mismatch", "The image source measurements are missing.")
    actual = {}
    for item in measured:
        if (type(item) is not dict or set(item) != {"path", "sha256"}
                or not isinstance(item["path"], str) or item["path"] in actual
                or not isinstance(item["sha256"], str) or not HASH.fullmatch(item["sha256"])):
            raise WorkerError("source_mismatch", "The image source measurements are invalid or duplicated.")
        actual[item["path"]] = item["sha256"]
    if any(actual.get(path) != value for path, value in expected.items()):
        raise WorkerError("source_mismatch", "The image build and isolation controls differ from the reviewed source closure.")


def validate_request(request):
    exact_keys(request, ("schema", "operation_id", "manifest", "manifest_sha256", "candidate_source", "candidate_sha256"), "request")
    if request["schema"] != "spawn.pnp.worker-check.v1":
        raise WorkerError("invalid_schema", "Unsupported worker request schema.")
    text(request["operation_id"], "operation_id")
    manifest = request["manifest"]
    exact_keys(manifest, (*PIN_FIELDS, "schema", "scope", "attempt_id", "gap_id", "file", "module", "statement", "statement_sha256", "imports"), "manifest")
    if manifest["schema"] != "spawn.pnp.proof-manifest.v1":
        raise WorkerError("invalid_schema", "Unsupported proof manifest schema.")
    validate_pins(manifest)
    if not isinstance(manifest["scope"], str) or not HASH.fullmatch(manifest["scope"]):
        raise WorkerError("invalid_scope", "scope must be the controller's canonical scope digest.")
    text(manifest["attempt_id"], "attempt_id")
    gap = text(manifest["gap_id"], "gap_id")
    if not re.fullmatch(r"L-[a-z0-9]+(?:-[a-z0-9]+)*", gap):
        raise WorkerError("invalid_gap", "gap_id is not an official gap identifier.")
    stem = gap.replace("-", "_")
    if manifest["file"] != f"lean/PEqualNP/Outside/{stem}.lean" or manifest["module"] != f"PEqualNP.Outside.{stem}":
        raise WorkerError("invalid_target", "The file and module must be derived from the assigned gap.")
    imports = manifest["imports"]
    if type(imports) is not list or len(imports) > MAX_IMPORTS or any(not isinstance(m, str) or not MODULE.fullmatch(m) or len(m) > 256 for m in imports) or len(imports) != len(set(imports)):
        raise WorkerError("invalid_imports", "imports must be a bounded list of distinct permitted modules.")
    for key, source, maximum in (
        ("statement_sha256", manifest.get("statement"), MAX_STATEMENT_BYTES),
        ("candidate_sha256", request.get("candidate_source"), MAX_CANDIDATE_BYTES),
    ):
        if not isinstance(source, str) or not source or len(source.encode("utf-8", errors="strict")) > maximum:
            raise WorkerError("source_size", "Candidate or statement exceeds its UTF-8 byte bound.")
        expected = manifest[key] if key == "statement_sha256" else request[key]
        if not isinstance(expected, str) or not HASH.fullmatch(expected) or sha256(source) != expected:
            raise WorkerError("input_hash_mismatch", "Candidate or statement digest does not match its exact bytes.")
    if request["manifest_sha256"] != digest(manifest):
        raise WorkerError("input_hash_mismatch", "Manifest digest does not match canonical manifest bytes.")
    return request


def intent_digest(request):
    return digest({"schema": "spawn.pnp.worker-intent.v1", "manifest_sha256": request["manifest_sha256"], "candidate_sha256": request["candidate_sha256"]})


def official_verdict(code, stdout, unchanged, candidate_module=None, candidate_sha256=None):
    """Classify retained official stdout against the exact immutable request."""
    if unchanged is not True or type(code) is not int:
        return "fault", "The official checker did not establish unchanged inputs.", None
    try:
        lines = stdout.decode("utf-8", errors="strict").splitlines()
    except UnicodeError:
        return "fault", "The official checker output was not valid UTF-8.", None
    last = lines[-1] if lines else ""
    manifests = [line[9:] for line in lines if line.startswith("MANIFEST ")]
    if code == 1 and last.startswith("REJECTED"):
        return "rejected", last[:4096], None
    if (code != 0 or not isinstance(candidate_module, str)
            or not last.startswith(f"ACCEPTED (check): {candidate_module}; ") or len(manifests) != 1):
        return "fault", "The official checker did not return complete proof-mode evidence.", None

    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate key")
            result[key] = value
        return result

    try:
        value = json.loads(manifests[0], object_pairs_hook=unique_object)
    except (ValueError, RecursionError):
        return "fault", "The official dependency manifest was not valid JSON.", None
    if type(value) is not dict or set(value) != {"rests_on", "defs"}:
        return "fault", "The official dependency manifest was malformed.", None
    for group in value.values():
        if type(group) is not list or len(group) > 16384:
            return "fault", "The official dependency manifest exceeded its bound.", None
        seen = set()
        for item in group:
            if type(item) is not dict or set(item) != {"module", "sha256"} or not isinstance(item["module"], str) or not re.fullmatch(r"PEqualNP(?:\.[A-Za-z][A-Za-z0-9_]*)+", item["module"]) or not isinstance(item["sha256"], str) or not HASH.fullmatch(item["sha256"]) or item["module"] in seen:
                return "fault", "The official dependency manifest contained an invalid entry.", None
            seen.add(item["module"])
    if {"module": candidate_module, "sha256": candidate_sha256} not in value["rests_on"]:
        return "fault", "The official dependency manifest did not bind the exact candidate.", None
    return "accepted", last[:4096], value


def empty_result(reason, verdict="fault", execution="isolated-official"):
    return {
        "verdict": verdict, "reason": reason, "exit_code": None, "signal": None,
        "timed_out": False, "output_limit_exceeded": False, "inputs_unchanged": False,
        "official_manifest": None, "execution": execution, "command": [],
        "stdout_bytes": b"", "stderr_bytes": b"", "wall_seconds": 2700,
    }


def make_receipt(job, result, limits):
    request = json.loads(job["request_json"])
    manifest = request["manifest"]
    verdict = result["verdict"]
    if verdict in ("accepted", "rejected"):
        observed, _, observed_manifest = official_verdict(
            result["exit_code"], result["stdout_bytes"], result["inputs_unchanged"],
            manifest["module"], request["candidate_sha256"],
        )
        if not (
            result["execution"] == "isolated-official" and result["signal"] is None
            and not result["timed_out"] and not result["output_limit_exceeded"]
            and observed == verdict and observed_manifest == result["official_manifest"]
        ):
            result = {**result, "verdict": "fault", "official_manifest": None,
                      "reason": "The result did not match retained official evidence for the original candidate."}
    receipt = {
        "schema": "spawn.pnp.worker-receipt.v1",
        **{key: manifest[key] for key in PIN_FIELDS},
        **{key: job[key] for key in ("check_id", "operation_id", "intent_sha256", "manifest_sha256", "candidate_sha256", "created_at", "started_at", "deadline_at")},
        **{key: manifest[key] for key in ("scope", "attempt_id", "statement_sha256")},
        **{key: result[key] for key in ("verdict", "reason", "exit_code", "signal", "timed_out", "output_limit_exceeded", "inputs_unchanged", "official_manifest", "execution", "command")},
        "finished_at": utc_now(),
        "limits": {**{key: limits[key] for key in ("cpu_count", "memory_bytes", "memory_swap_bytes", "pids", "queue_seconds", "output_bytes")}, "wall_seconds": result["wall_seconds"]},
    }
    for stream in ("stdout", "stderr"):
        data = result[f"{stream}_bytes"]
        receipt[stream] = {"sha256": sha256(data), "bytes": len(data), "limit_bytes": limits["output_bytes"], "truncated": result["output_limit_exceeded"]}
    receipt["receipt_sha256"] = digest(receipt)
    return receipt
