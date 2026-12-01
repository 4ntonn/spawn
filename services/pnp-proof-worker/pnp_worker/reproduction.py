"""Local-only reproduction checks. Receipt consistency is not proof or authority."""
import json
from .contracts import (
    DEFAULT_LIMITS, PIN_FIELDS, canonical, digest, intent_digest,
    official_verdict, sha256, validate_request,
)


def reproduction_scope(profile):
    # Bind the complete installed profile, including resource and source policy.
    # V1 local examples did not bind the full profile; never reuse their journal.
    return digest({"fixture": "local-pnp-reproduction-v2", "profile_sha256": digest(profile)})


def assert_reproduction_journal(store, cases):
    expected = {request["operation_id"]: canonical(validate_request(request)) for _, request in cases}
    if len(expected) != len(cases):
        raise ValueError("Duplicate reproduction originals")
    with store.connection() as db:
        if db.execute("SELECT 1 FROM qualifications LIMIT 1").fetchone() is not None:
            raise ValueError("Use a separate unqualified reproduction journal")
        for row in db.execute("SELECT operation_id, request_json, check_id, intent_sha256 FROM checks"):
            if expected.get(row["operation_id"]) != row["request_json"]:
                raise ValueError("Reproduction journal contains unrelated originals")
            request = json.loads(row["request_json"])
            intent = intent_digest(request)
            if row["check_id"] != intent or row["intent_sha256"] != intent:
                raise ValueError("Reproduction journal contains a changed original identity")


def verify_reproduction_receipt(request, item, original, profile, expected_verdict, read_stream):
    """Recheck the retained bytes of an exact local original, never launch work."""
    validate_request(request)
    manifest = request["manifest"]
    if manifest["scope"] != reproduction_scope(profile):
        raise ValueError("Worker profile changed")
    if any(manifest[k] != profile["pins"][k] for k in PIN_FIELDS):
        raise ValueError("Request checker pins changed")
    intent = intent_digest(request)
    identity = {"check_id": intent, "intent_sha256": intent, "operation_id": request["operation_id"],
                "manifest_sha256": request["manifest_sha256"], "candidate_sha256": request["candidate_sha256"],
                "scope": manifest["scope"], "attempt_id": manifest["attempt_id"]}
    if item != original or item.get("schema") != "spawn.pnp.worker-snapshot.v1" or item.get("state") != "completed" or any(item.get(k) != v for k, v in identity.items()):
        raise ValueError("Original snapshot binding changed")
    receipt = item.get("receipt")
    if type(receipt) is not dict or receipt.get("schema") != "spawn.pnp.worker-receipt.v1":
        raise ValueError("Original receipt missing")
    pins = {**identity, **{k: manifest[k] for k in PIN_FIELDS}, "statement_sha256": manifest["statement_sha256"]}
    if any(receipt.get(k) != v for k, v in pins.items()):
        raise ValueError("Original receipt binding changed")
    unsigned = {k: v for k, v in receipt.items() if k != "receipt_sha256"}
    if digest(unsigned) != receipt.get("receipt_sha256"):
        raise ValueError("Receipt digest mismatch")
    if expected_verdict not in ("accepted", "rejected") or receipt.get("verdict") != expected_verdict or receipt.get("execution") != "isolated-official" or receipt.get("signal") is not None or receipt.get("timed_out") is not False or receipt.get("output_limit_exceeded") is not False or receipt.get("inputs_unchanged") is not True:
        raise ValueError("No expected complete official verdict")
    limits = {**DEFAULT_LIMITS, **profile.get("limits", {})}
    recorded = receipt.get("limits", {})
    for key in ("cpu_count", "memory_bytes", "memory_swap_bytes", "pids", "queue_seconds", "output_bytes"):
        if recorded.get(key) != limits[key]:
            raise ValueError("Retained resource limits changed")
    wall = recorded.get("wall_seconds")
    if type(wall) is not int or not 0 < wall <= limits["max_wall_seconds"]:
        raise ValueError("Retained wall bound changed")
    command = receipt.get("command")
    if type(command) is not list or len(command) != 9 or command[:3] != ["timeout", "-k", "30"] or command[3] not in {str(min(1200 + 240 * n, 2700)) for n in range(17)} or command[4:] != ["node", "/work/base/tools/check-lean.mjs", "/work/base/" + manifest["file"], "/work/control/statement.txt", "check"]:
        raise ValueError("Retained checker command changed")
    outputs = {}
    for stream in ("stdout", "stderr"):
        info = receipt.get(stream, {})
        if type(info.get("bytes")) is not int or not 0 <= info["bytes"] <= limits["output_bytes"] or info.get("limit_bytes") != limits["output_bytes"] or info.get("truncated") is not False:
            raise ValueError("Retained checker output bounds changed")
        data = read_stream(stream, limits["output_bytes"])
        if type(data) is not bytes or len(data) != info["bytes"] or sha256(data) != info.get("sha256"):
            raise ValueError("Retained checker output changed")
        outputs[stream] = data
    if sum(map(len, outputs.values())) > limits["output_bytes"]:
        raise ValueError("Aggregate output bound exceeded")
    verdict, _, dependencies = official_verdict(receipt.get("exit_code"), outputs["stdout"], receipt["inputs_unchanged"], manifest["module"], request["candidate_sha256"])
    if verdict != expected_verdict or dependencies != receipt.get("official_manifest"):
        raise ValueError("Retained official evidence changed")
    return receipt
