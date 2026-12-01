"""Independent Python consumer of exported SPAWN v1 synthetic exchange vectors.

No network, credentials, native storage, inference or authoritative effects.
"""
import argparse
import copy
import hashlib
import json
import os
import re
import sqlite3
import stat
import tempfile
import threading
from pathlib import Path

VERSION = "spawn.research.exchange.v1"
BOUND = 32768
MAX_FILE_BYTES = 5 * 1024 * 1024
MAX_VECTOR_BYTES = 256 * 1024
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}")
DIGEST = re.compile(r"sha256:[a-f0-9]{64}")
GIT = re.compile(r"(?:[a-f0-9]{40}|[a-f0-9]{64})")
CAP_MICRO_USD = re.compile(r"[1-9][0-9]{0,15}")
CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")

RECORD_KEYS = frozenset(("envelope", "envelope_sha256", "original_scope"))
ENVELOPE_KEYS = frozenset((
    "version", "assignment", "source", "target", "actor", "message_id", "thread_id",
    "reply_to", "sequence", "original_key", "grant", "disclosure", "expires_at_ms",
    "payload", "payload_sha256",
))
BUDGET_MODES = frozenset(("external_self", "contributor_native", "room_review", "requester_native"))
REQUEST_PURPOSES = frozenset(("research", "specialist", "review"))
DISCLOSURE_PURPOSES = frozenset(("research", "specialist", "review", "verification"))


class Rejected(Exception):
    pass


def require(condition, code):
    if not condition:
        raise Rejected(code)


def canonical(value):
    parts, size = [], 0

    def write(text):
        nonlocal size
        try:
            size += len(text.encode("utf-8"))
        except UnicodeError:
            raise Rejected("RESEARCH_INVALID") from None
        require(size <= BOUND, "RESEARCH_SIZE")
        parts.append(text)

    def emit(v, depth=0):
        require(depth <= 16, "RESEARCH_DEPTH")
        if v is None or type(v) is bool or type(v) is str:
            if type(v) is str:
                require(len(v) <= BOUND, "RESEARCH_SIZE")
            write(json.dumps(v, ensure_ascii=False, separators=(",", ":")))
        elif type(v) is int:
            require(0 <= v <= 2**53 - 1, "RESEARCH_INVALID")
            write(str(v))
        elif type(v) is list:
            require(len(v) <= 128, "RESEARCH_INVALID")
            write("[")
            for i, item in enumerate(v):
                if i:
                    write(",")
                emit(item, depth + 1)
            write("]")
        elif type(v) is dict:
            require(len(v) <= 64 and all(type(k) is str and ID.fullmatch(k) for k in v), "RESEARCH_INVALID")
            write("{")
            for i, k in enumerate(sorted(v)):
                if i:
                    write(",")
                write(json.dumps(k) + ":")
                emit(v[k], depth + 1)
            write("}")
        else:
            raise Rejected("RESEARCH_INVALID")

    emit(value)
    return "".join(parts)


def sha(raw):
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def digest(value):
    return sha(canonical(value).encode("utf-8"))


def _require_obj(v, keys, code="RESEARCH_INVALID"):
    require(type(v) is dict and frozenset(v.keys()) == keys, code)


def _require_id(v):
    require(type(v) is str and bool(ID.fullmatch(v)), "RESEARCH_INVALID")


def _require_digest(v):
    require(type(v) is str and bool(DIGEST.fullmatch(v)), "RESEARCH_INVALID")


def _require_int(v, minimum=0):
    require(type(v) is int and minimum <= v <= 2**53 - 1, "RESEARCH_INVALID")


def _require_str(v, max_bytes):
    require(type(v) is str and 0 < len(v) <= max_bytes, "RESEARCH_INVALID")
    try:
        encoded = v.encode("utf-8")
    except UnicodeError:
        raise Rejected("RESEARCH_INVALID") from None
    require(len(encoded) <= max_bytes, "RESEARCH_INVALID")


def _require_nullable(v, fn):
    if v is not None:
        fn(v)


def _validate_scope(v):
    _require_obj(v, frozenset(("agenda_id", "question_id", "assignment_id")))
    for val in v.values():
        _require_id(val)


def _validate_endpoint(v):
    _require_obj(v, frozenset(("room_ref", "project_ref")))
    _require_id(v["room_ref"])
    _require_id(v["project_ref"])


def _validate_actor(v):
    _require_obj(v, frozenset(("principal_ref", "installation_ref", "agent_ref")))
    _require_id(v["principal_ref"])
    _require_nullable(v["installation_ref"], _require_id)
    _require_nullable(v["agent_ref"], _require_id)


def _validate_path(v):
    _require_str(v, 512)
    require(not v.startswith("/") and "\\" not in v and not CONTROL_CHARS.search(v), "RESEARCH_INVALID")
    for seg in v.split("/"):
        require(bool(seg) and seg not in (".", "..") and seg.lower() != ".git", "RESEARCH_INVALID")


def _validate_source(v):
    require(type(v) is dict, "RESEARCH_INVALID")
    if v.get("kind") == "file":
        _require_obj(v, frozenset(("kind", "manifest_ref", "manifest_sha256", "artifact_ref", "sha256", "size_bytes")))
        _require_id(v["manifest_ref"])
        _require_digest(v["manifest_sha256"])
        _require_id(v["artifact_ref"])
        _require_digest(v["sha256"])
        _require_int(v["size_bytes"], 1)
        require(v["size_bytes"] <= MAX_FILE_BYTES, "RESEARCH_INVALID")
    else:
        _require_obj(v, frozenset(("kind", "repo_ref", "base", "commit", "tree", "files")))
        require(v["kind"] == "git", "RESEARCH_INVALID")
        _require_id(v["repo_ref"])
        for field in ("base", "commit", "tree"):
            require(type(v[field]) is str and bool(GIT.fullmatch(v[field])), "RESEARCH_INVALID")
        require(len(v["base"]) == len(v["commit"]) == len(v["tree"]), "RESEARCH_INVALID")
        require(type(v["files"]) is list and 0 < len(v["files"]) <= 32, "RESEARCH_INVALID")
        seen_paths = set()
        for f in v["files"]:
            _require_obj(f, frozenset(("path", "sha256", "size_bytes")))
            _validate_path(f["path"])
            _require_digest(f["sha256"])
            _require_int(f["size_bytes"], 1)
            require(f["size_bytes"] <= MAX_FILE_BYTES, "RESEARCH_INVALID")
            seen_paths.add(f["path"])
        require(len(seen_paths) == len(v["files"]), "RESEARCH_INVALID")


def _validate_budget(v):
    _require_obj(v, frozenset(("mode", "payer_ref", "cap_micro_usd", "authorization_ref")))
    require(type(v["mode"]) is str and v["mode"] in BUDGET_MODES, "RESEARCH_INVALID")
    _require_id(v["payer_ref"])
    if v["mode"] == "external_self":
        require(v["cap_micro_usd"] is None and v["authorization_ref"] is None, "RESEARCH_INVALID")
    else:
        require(type(v["cap_micro_usd"]) is str and bool(CAP_MICRO_USD.fullmatch(v["cap_micro_usd"])), "RESEARCH_INVALID")
        _require_id(v["authorization_ref"])


def _validate_capability_pin(v):
    _require_obj(v, frozenset(("capability_id", "revision", "descriptor_sha256")))
    _require_id(v["capability_id"])
    _require_int(v["revision"], 1)
    _require_digest(v["descriptor_sha256"])


def _validate_candidate(v):
    _require_obj(v, frozenset((
        "candidate_id", "revision", "parent_sha256", "statement_sha256",
        "producer_ref", "source", "checker_policy_sha256", "supporting_evidence",
    )))
    _require_id(v["candidate_id"])
    _require_int(v["revision"], 1)
    _require_nullable(v["parent_sha256"], _require_digest)
    require((v["revision"] == 1) == (v["parent_sha256"] is None), "RESEARCH_INVALID")
    _require_digest(v["statement_sha256"])
    _require_id(v["producer_ref"])
    _validate_source(v["source"])
    _require_digest(v["checker_policy_sha256"])
    require(type(v["supporting_evidence"]) is list and len(v["supporting_evidence"]) <= 8, "RESEARCH_INVALID")
    seen_evidence = set()
    for item in v["supporting_evidence"]:
        _require_obj(item, frozenset(("candidate_sha256", "source")))
        _require_digest(item["candidate_sha256"])
        _validate_source(item["source"])
        seen_evidence.add(item["candidate_sha256"])
    require(len(seen_evidence) == len(v["supporting_evidence"]), "RESEARCH_INVALID")


def _validate_payload(v):
    require(type(v) is dict, "RESEARCH_INVALID")
    kind = v.get("kind")
    if kind == "request":
        _require_obj(v, frozenset(("kind", "purpose", "question_sha256", "input", "capability", "budget", "parent_thread")))
        require(type(v["purpose"]) is str and v["purpose"] in REQUEST_PURPOSES, "RESEARCH_INVALID")
        _require_digest(v["question_sha256"])
        _require_nullable(v["input"], _validate_source)
        _require_nullable(v["capability"], _validate_capability_pin)
        _validate_budget(v["budget"])
        _require_nullable(v["parent_thread"], _require_id)
        require(v["purpose"] != "specialist" or (v["capability"] is not None and v["parent_thread"] is not None), "RESEARCH_INVALID")
    elif kind in ("accept", "decline", "cancel", "withdraw"):
        _require_obj(v, frozenset(("kind", "reason")))
        _require_str(v["reason"], 2048)
    elif kind in ("clarify", "progress"):
        _require_obj(v, frozenset(("kind", "text")))
        _require_str(v["text"], 2048)
    elif kind in ("candidate", "correction"):
        _require_obj(v, frozenset(("kind", "candidate")))
        _validate_candidate(v["candidate"])
        if kind == "correction":
            require(v["candidate"]["revision"] > 1, "RESEARCH_INVALID")
    elif kind == "review_request":
        _require_obj(v, frozenset(("kind", "candidate_sha256")))
        _require_digest(v["candidate_sha256"])
    elif kind == "review":
        _require_obj(v, frozenset(("kind", "candidate_sha256", "verdict", "evidence_sha256")))
        _require_digest(v["candidate_sha256"])
        require(v["verdict"] in ("approve", "reject", "inconclusive"), "RESEARCH_INVALID")
        _require_digest(v["evidence_sha256"])
    elif kind == "verify":
        _require_obj(v, frozenset(("kind", "candidate_sha256", "checker_policy_sha256")))
        _require_digest(v["candidate_sha256"])
        _require_digest(v["checker_policy_sha256"])
    elif kind == "verification":
        _require_obj(v, frozenset(("kind", "candidate_sha256", "checker_policy_sha256", "receipt_sha256", "evidence_class", "verdict")))
        _require_digest(v["candidate_sha256"])
        _require_digest(v["checker_policy_sha256"])
        _require_digest(v["receipt_sha256"])
        require(v["evidence_class"] in ("synthetic", "local_checker"), "RESEARCH_INVALID")
        require(v["verdict"] in ("pass", "fail", "unknown"), "RESEARCH_INVALID")
    else:
        raise Rejected("RESEARCH_KIND")


def parse_envelope(e):
    canonical(e)
    _require_obj(e, ENVELOPE_KEYS)
    require(e["version"] == VERSION, "RESEARCH_VERSION")
    _validate_scope(e["assignment"])
    _validate_endpoint(e["source"])
    _validate_endpoint(e["target"])
    _validate_actor(e["actor"])
    require(
        e["source"]["room_ref"] != e["target"]["room_ref"] or e["source"]["project_ref"] != e["target"]["project_ref"],
        "RESEARCH_INVALID",
    )
    _require_id(e["message_id"])
    _require_id(e["thread_id"])
    _require_id(e["original_key"])
    _require_nullable(e["reply_to"], _require_id)
    _require_int(e["sequence"], 1)
    _validate_payload(e["payload"])
    if e["payload"]["kind"] == "request":
        require(e["sequence"] == 1 and e["reply_to"] is None, "RESEARCH_INVALID")
    else:
        require(e["sequence"] > 1 and e["reply_to"] is not None, "RESEARCH_INVALID")
    _require_obj(e["grant"], frozenset(("ref", "epoch")))
    _require_id(e["grant"]["ref"])
    _require_int(e["grant"]["epoch"], 1)
    _require_obj(e["disclosure"], frozenset(("decision_ref", "policy_sha256", "purpose", "recipient")))
    _require_id(e["disclosure"]["decision_ref"])
    _require_digest(e["disclosure"]["policy_sha256"])
    require(type(e["disclosure"]["purpose"]) is str and e["disclosure"]["purpose"] in DISCLOSURE_PURPOSES, "RESEARCH_INVALID")
    _validate_endpoint(e["disclosure"]["recipient"])
    require(canonical(e["target"]) == canonical(e["disclosure"]["recipient"]), "RESEARCH_RECIPIENT")
    _require_int(e["expires_at_ms"], 1)
    _require_digest(e["payload_sha256"])
    if e["payload"]["kind"] == "request":
        require(e["disclosure"]["purpose"] == e["payload"]["purpose"], "RESEARCH_INVALID")
    return e


def original_scope(e):
    return canonical({"version": VERSION, "assignment": e["assignment"], "source": e["source"],
                      "principal_ref": e["actor"]["principal_ref"], "original_key": e["original_key"]})


def verify(record):
    _require_obj(record, RECORD_KEYS)
    e = parse_envelope(record["envelope"])
    _require_digest(record["envelope_sha256"])
    require(type(record["original_scope"]) is str, "RESEARCH_ORIGINAL_SCOPE")
    require(e["payload_sha256"] == digest(e["payload"]), "RESEARCH_PAYLOAD_DIGEST")
    require(record["envelope_sha256"] == digest(e), "RESEARCH_ENVELOPE_DIGEST")
    require(record["original_scope"] == original_scope(e), "RESEARCH_ORIGINAL_SCOPE")
    return e


def binding(e):
    return canonical({k: e[k] for k in (
        "actor", "assignment", "source", "target", "grant", "disclosure", "expires_at_ms", "payload_sha256",
    )})


def make_approval(e, *, active=True, disclosure_active=True):
    return {
        "active": active,
        "disclosure_active": disclosure_active,
        "expires_at_ms": e["expires_at_ms"],
        "binding": binding(e),
    }


def init_db(db):
    db.execute("PRAGMA busy_timeout = 5000")
    db.execute(
        "CREATE TABLE IF NOT EXISTS originals ("
        "scope TEXT PRIMARY KEY NOT NULL, "
        "fingerprint TEXT NOT NULL, "
        "receipt TEXT NOT NULL)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS threads ("
        "thread_id TEXT PRIMARY KEY NOT NULL, "
        "assignment TEXT NOT NULL, "
        "sequence INTEGER NOT NULL, "
        "last_message_id TEXT NOT NULL)"
    )
    db.commit()


def receive(db, record, approval, actor, now=10):
    """Synthetic peer replay check only; authority comes from the fixture, not the envelope."""
    e = verify(record)
    require(type(now) is int and now >= 0 and type(approval) is dict, "AUTH_GRANT")
    approved_expires = approval.get("expires_at_ms")
    require(
        approval.get("active") is True
        and type(approved_expires) is int
        and approved_expires == e["expires_at_ms"]
        and approved_expires > now
        and e["expires_at_ms"] > now,
        "AUTH_GRANT",
    )
    require(approval.get("disclosure_active") is True, "AUTH_DISCLOSURE")
    require(actor == e["actor"], "AUTH_ACTOR")
    require(approval.get("binding") == binding(e), "AUTH_SCOPE")
    key, fingerprint = original_scope(e), digest(e)
    assignment_json = canonical(e["assignment"])
    started_tx = False
    if not db.in_transaction:
        db.execute("BEGIN IMMEDIATE")
        started_tx = True
    try:
        row = db.execute("SELECT fingerprint, receipt FROM originals WHERE scope=?", (key,)).fetchone()
        if row:
            require(row[0] == fingerprint, "ORIGINAL_CONFLICT")
            if started_tx:
                db.commit()
            return row[1]
        trow = db.execute(
            "SELECT assignment, sequence, last_message_id FROM threads WHERE thread_id=?",
            (e["thread_id"],),
        ).fetchone()
        if trow is None:
            require(e["payload"]["kind"] == "request" and e["sequence"] == 1 and e["reply_to"] is None, "THREAD_START")
        else:
            require(trow[0] == assignment_json, "THREAD_ASSIGNMENT")
            require(e["sequence"] == trow[1] + 1 and e["reply_to"] == trow[2], "STALE_OR_ORDER")
        receipt = canonical({"message_id": e["message_id"], "hash": fingerprint, "transport": "synthetic"})
        cur = db.execute(
            "INSERT OR IGNORE INTO originals (scope, fingerprint, receipt) VALUES (?, ?, ?)",
            (key, fingerprint, receipt),
        )
        if cur.rowcount == 0:
            row = db.execute("SELECT fingerprint, receipt FROM originals WHERE scope=?", (key,)).fetchone()
            require(row is not None and row[0] == fingerprint, "ORIGINAL_CONFLICT")
            if started_tx:
                db.commit()
            return row[1]
        if trow is None:
            db.execute(
                "INSERT INTO threads (thread_id, assignment, sequence, last_message_id) VALUES (?, ?, ?, ?)",
                (e["thread_id"], assignment_json, e["sequence"], e["message_id"]),
            )
        else:
            db.execute(
                "UPDATE threads SET sequence=?, last_message_id=? WHERE thread_id=?",
                (e["sequence"], e["message_id"], e["thread_id"]),
            )
        if started_tx:
            db.commit()
        return receipt
    except BaseException:
        if started_tx and db.in_transaction:
            db.rollback()
        raise


def read_regular_bounded(path, limit, code):
    p = Path(path)
    try:
        st = p.lstat()
    except OSError:
        raise Rejected(code) from None
    require(stat.S_ISREG(st.st_mode), code)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(p, flags)
    except OSError:
        raise Rejected(code) from None
    try:
        fst = os.fstat(fd)
        require(stat.S_ISREG(fst.st_mode), code)
        with os.fdopen(fd, "rb") as stream:
            fd = -1
            raw = stream.read(limit + 1)
    except Rejected:
        raise
    except OSError:
        raise Rejected(code) from None
    finally:
        if fd != -1:
            os.close(fd)
    require(len(raw) <= limit, code)
    return raw


def load_json_strict(raw_bytes):
    def no_duplicate_keys(pairs):
        obj = {}
        for k, v in pairs:
            require(k not in obj, "RESEARCH_DUPLICATE_KEY")
            obj[k] = v
        return obj

    try:
        text = raw_bytes.decode("utf-8")
        return json.loads(text, object_pairs_hook=no_duplicate_keys)
    except Rejected:
        raise
    except (UnicodeError, json.JSONDecodeError):
        raise Rejected("RESEARCH_INVALID") from None


def load_vectors(path):
    raw = read_regular_bounded(path, MAX_VECTOR_BYTES, "RESEARCH_SIZE")
    data = load_json_strict(raw)
    _require_obj(data, frozenset(("candidate", "selected", "original", "changed", "bytes")))
    require(type(data["bytes"]) is str, "RESEARCH_INVALID")
    return data


def download(retained, locator, grant, recipient, now=10):
    require(type(now) is int and now >= 0 and type(grant) is dict, "READ_DENIED")
    require(
        grant.get("active") is True
        and type(grant.get("expires")) is int
        and grant["expires"] > now
        and grant.get("recipient") == recipient
        and type(locator) is dict
        and grant.get("locator") == canonical(locator),
        "READ_DENIED",
    )
    _validate_source(locator)
    require(locator.get("kind") != "git" and "sha256" in locator and "size_bytes" in locator, "READ_DENIED")
    raw = read_regular_bounded(retained, MAX_FILE_BYTES, "BYTES")
    require(sha(raw) == locator["sha256"] and len(raw) == locator["size_bytes"], "BYTES")
    return raw


def expect(code, fn):
    try:
        fn()
    except Rejected as exc:
        require(str(exc) == code, "WRONG_REJECTION: " + str(exc))
        return
    raise Rejected("EXPECTED_REJECTION: " + code)


def _resign(record, mutate):
    copy_rec = copy.deepcopy(record)
    mutate(copy_rec["envelope"])
    copy_rec["envelope"]["payload_sha256"] = digest(copy_rec["envelope"]["payload"])
    copy_rec["envelope_sha256"] = digest(copy_rec["envelope"])
    copy_rec["original_scope"] = original_scope(copy_rec["envelope"])
    return copy_rec


def _test_review_guards(vectors):
    # Each digest corruption isolates its own check instead of re-signing all fields.
    def flip(value):
        return value[:-1] + ("0" if value[-1] != "0" else "1")

    original = vectors["original"]
    e = verify(original)
    bad_payload = copy.deepcopy(original)
    bad_payload["envelope"]["payload_sha256"] = flip(e["payload_sha256"])
    bad_payload["envelope_sha256"] = digest(bad_payload["envelope"])
    expect("RESEARCH_PAYLOAD_DIGEST", lambda: verify(bad_payload))
    bad_envelope = {**original, "envelope_sha256": flip(original["envelope_sha256"])}
    expect("RESEARCH_ENVELOPE_DIGEST", lambda: verify(bad_envelope))
    other_scope = original_scope({**e, "original_key": "review_other_original"})
    expect("RESEARCH_ORIGINAL_SCOPE", lambda: verify({**original, "original_scope": other_scope}))

    db = sqlite3.connect(":memory:")
    try:
        init_db(db)
        receive(db, original, make_approval(e), e["actor"])

        def followup(env):
            env.update(sequence=2, reply_to=e["message_id"], original_key="review_followup",
                       message_id="review_followup", payload={"kind": "clarify", "text": "clarification"})

        valid = _resign(original, followup)
        unknown = _resign(valid, lambda env: env.__setitem__("thread_id", "review_unknown_thread"))
        expect("THREAD_START", lambda: receive(db, unknown, make_approval(unknown["envelope"]), e["actor"]))
        foreign = _resign(valid, lambda env: env["assignment"].__setitem__("assignment_id", "review_other_assignment"))
        expect("THREAD_ASSIGNMENT", lambda: receive(db, foreign, make_approval(foreign["envelope"]), e["actor"]))
        require(db.execute("SELECT COUNT(*) FROM originals").fetchone()[0] == 1, "UNEXPECTED_EFFECT")
        receive(db, valid, make_approval(valid["envelope"]), e["actor"])
        require(db.execute("SELECT COUNT(*) FROM originals").fetchone()[0] == 2, "MISSING_EFFECT")
    finally:
        db.close()

    selected = verify(vectors["selected"])
    locator, recipient = selected["payload"]["input"], selected["target"]
    raw = vectors["bytes"].encode("utf-8")
    grant = {"active": True, "expires": 100, "recipient": recipient, "locator": canonical(locator)}
    git_locator = {"kind": "git", "repo_ref": "review_repo", "base": "a" * 40,
                   "commit": "b" * 40, "tree": "c" * 40,
                   "files": [{"path": "proof.lean", "sha256": locator["sha256"], "size_bytes": locator["size_bytes"]}]}
    git_grant = {**grant, "locator": canonical(git_locator)}
    with tempfile.TemporaryDirectory() as tmp:
        retained = Path(tmp) / "retained"
        retained.write_bytes(raw)
        require(download(retained, locator, grant, recipient) == raw, "DOWNLOAD")
        expect("READ_DENIED", lambda: download(retained, git_locator, git_grant, recipient))

def _test_verify_invariants(vectors):
    expect("RESEARCH_INVALID", lambda: verify(None))
    expect("RESEARCH_INVALID", lambda: verify({}))
    expect("RESEARCH_INVALID", lambda: verify([]))
    expect("RESEARCH_INVALID", lambda: verify({**vectors["original"], "extra": 1}))

    def set_bool_expiry(env):
        env["expires_at_ms"] = True

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["original"], set_bool_expiry)))

    def set_bool_seq(env):
        env["sequence"] = True

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["original"], set_bool_seq)))

    def set_bool_size(env):
        env["payload"]["input"]["size_bytes"] = True

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["selected"], set_bool_size)))

    def set_self_target(env):
        env["source"] = copy.deepcopy(env["target"])

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["original"], set_self_target)))

    def set_wrong_recipient(env):
        env["disclosure"]["recipient"] = copy.deepcopy(env["source"])

    expect("RESEARCH_RECIPIENT", lambda: verify(_resign(vectors["original"], set_wrong_recipient)))

    def set_unknown_kind(env):
        env["payload"]["kind"] = "unknown_kind"

    expect("RESEARCH_KIND", lambda: verify(_resign(vectors["original"], set_unknown_kind)))

    def set_bad_request_seq(env):
        env["sequence"] = 2
        env["reply_to"] = "msg_0"

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["original"], set_bad_request_seq)))

    def set_extra_env_key(env):
        env["extra"] = "nope"

    expect("RESEARCH_INVALID", lambda: verify(_resign(vectors["original"], set_extra_env_key)))


def _test_concurrent_receive(tmp, vectors):
    e = vectors["original"]["envelope"]
    approval = make_approval(e)

    # Identical concurrent replay race: both threads must converge on the same receipt.
    replay_db = Path(tmp) / "race_replay.sqlite"
    init_conn = sqlite3.connect(replay_db)
    init_db(init_conn)
    init_conn.close()
    barrier = threading.Barrier(2)
    results = []
    errors = []

    def replay_worker():
        conn = sqlite3.connect(replay_db)
        conn.execute("PRAGMA busy_timeout = 5000")
        try:
            barrier.wait()
            results.append(receive(conn, vectors["original"], approval, e["actor"]))
        except Exception as exc:
            errors.append(exc)
        finally:
            conn.close()

    threads = [threading.Thread(target=replay_worker), threading.Thread(target=replay_worker)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    require(not errors and len(results) == 2 and results[0] == results[1], "CONCURRENT_REPLAY")
    check_conn = sqlite3.connect(replay_db)
    require(check_conn.execute("SELECT COUNT(*) FROM originals").fetchone()[0] == 1, "DUPLICATE_EFFECT")
    check_conn.close()

    # Conflicting concurrent original_key race: one commits, one gets ORIGINAL_CONFLICT (never IntegrityError).
    conflict_db = Path(tmp) / "race_conflict.sqlite"
    init_conn = sqlite3.connect(conflict_db)
    init_db(init_conn)
    init_conn.close()
    barrier2 = threading.Barrier(2)
    outcomes = []

    def conflict_worker(rec, appr):
        conn = sqlite3.connect(conflict_db)
        conn.execute("PRAGMA busy_timeout = 5000")
        try:
            barrier2.wait()
            receive(conn, rec, appr, rec["envelope"]["actor"])
            outcomes.append("OK")
        except Rejected as exc:
            outcomes.append(str(exc))
        except Exception as exc:
            outcomes.append(type(exc).__name__)
        finally:
            conn.close()

    changed_appr = make_approval(vectors["changed"]["envelope"])
    t1 = threading.Thread(target=conflict_worker, args=(vectors["original"], approval))
    t2 = threading.Thread(target=conflict_worker, args=(vectors["changed"], changed_appr))
    t1.start()
    t2.start()
    t1.join()
    t2.join()
    require(sorted(outcomes) == ["OK", "ORIGINAL_CONFLICT"], "CONCURRENT_CONFLICT")


def run(vectors):
    for key in ("candidate", "selected", "original", "changed"):
        verify(vectors[key])
    _test_verify_invariants(vectors)
    _test_review_guards(vectors)

    e = vectors["original"]["envelope"]
    changed = vectors["changed"]
    approval = make_approval(e)
    require(original_scope(e) == original_scope(changed["envelope"]), "SCOPE_PARITY")

    # JSON strictness: duplicate keys rejected.
    expect("RESEARCH_DUPLICATE_KEY", lambda: load_json_strict(b'{"a":1,"a":2}'))

    with tempfile.TemporaryDirectory() as tmp:
        dbpath = Path(tmp) / "peer.sqlite"
        db = sqlite3.connect(dbpath)
        init_db(db)
        # NOT NULL constraint on originals.
        try:
            db.execute("INSERT INTO originals VALUES (?, ?, ?)", ("s", None, "r"))
            raise Rejected("EXPECTED_NOT_NULL")
        except sqlite3.IntegrityError:
            db.rollback()
        first = receive(db, vectors["original"], approval, e["actor"])
        db.close()

        # Reopen after restart: replay, conflict, auth checks, and persisted thread causal state.
        db = sqlite3.connect(dbpath)
        db.execute("PRAGMA busy_timeout = 5000")
        try:
            require(receive(db, vectors["original"], approval, e["actor"]) == first, "REPLAY")
            expect("ORIGINAL_CONFLICT", lambda: receive(db, changed, make_approval(changed["envelope"]), e["actor"]))
            expect("AUTH_GRANT", lambda: receive(db, vectors["original"], {**approval, "active": False}, e["actor"]))
            expect("AUTH_GRANT", lambda: receive(db, vectors["original"], approval, e["actor"], now=1000))
            expect("AUTH_DISCLOSURE", lambda: receive(db, vectors["original"], {**approval, "disclosure_active": False}, e["actor"]))
            expect("AUTH_ACTOR", lambda: receive(db, vectors["original"], approval, {**e["actor"], "agent_ref": "other"}))
            expect("AUTH_SCOPE", lambda: receive(db, vectors["original"], {**approval, "binding": "changed"}, e["actor"]))

            # Forging expires_at_ms on the wire and recomputing envelope_sha256 fails AUTH_GRANT.
            forged_expiry = _resign(vectors["original"], lambda env: env.__setitem__("expires_at_ms", 99999999))
            expect("AUTH_GRANT", lambda: receive(db, forged_expiry, approval, e["actor"], now=1000))
            expect("AUTH_GRANT", lambda: receive(db, forged_expiry, approval, e["actor"], now=10))

            # Mutating an envelope field against an unchanged approval fails AUTH_SCOPE.
            mutated_scope = _resign(
                vectors["original"],
                lambda env: env["grant"].__setitem__("epoch", env["grant"]["epoch"] + 1),
            )
            expect("AUTH_SCOPE", lambda: receive(db, mutated_scope, approval, e["actor"]))

            # Persisted thread causal state across restart: stale reply_to / wrong sequence rejected, valid seq=2 accepted.
            def make_followup(seq, reply_to, orig_key, msg_id):
                def mut(env):
                    env["sequence"] = seq
                    env["reply_to"] = reply_to
                    env["original_key"] = orig_key
                    env["message_id"] = msg_id
                    env["payload"] = {"kind": "clarify", "text": "clarification"}
                return _resign(vectors["original"], mut)

            stale_reply = make_followup(2, "wrong_msg", "k_stale", "m_stale")
            expect("STALE_OR_ORDER", lambda: receive(db, stale_reply, make_approval(stale_reply["envelope"]), e["actor"]))
            skipped_seq = make_followup(3, e["message_id"], "k_skip", "m_skip")
            expect("STALE_OR_ORDER", lambda: receive(db, skipped_seq, make_approval(skipped_seq["envelope"]), e["actor"]))
            valid_seq2 = make_followup(2, e["message_id"], "k_seq2", "m_seq2")
            receive(db, valid_seq2, make_approval(valid_seq2["envelope"]), e["actor"])
            require(db.execute("SELECT COUNT(*) FROM originals").fetchone()[0] == 2, "DUPLICATE_EFFECT")
        finally:
            db.close()

        # Reopen again to confirm seq=2 persisted across restart (another seq=2 with new original_key must fail).
        db = sqlite3.connect(dbpath)
        db.execute("PRAGMA busy_timeout = 5000")
        try:
            dup_seq2 = make_followup(2, e["message_id"], "k_seq2_dup", "m_seq2_dup")
            expect("STALE_OR_ORDER", lambda: receive(db, dup_seq2, make_approval(dup_seq2["envelope"]), e["actor"]))
        finally:
            db.close()

        _test_concurrent_receive(tmp, vectors)

        # Selected offline bytes: separate delivery_grant vs read_grant, truncation, tampering, symlink/dir/size bounds.
        candidate = vectors["candidate"]["envelope"]["payload"]["candidate"]["source"]
        selected = vectors["selected"]["envelope"]
        locator = selected["payload"]["input"]
        require(candidate == locator, "SELECTION")
        raw = vectors["bytes"].encode("utf-8")
        source, retained = Path(tmp) / "source", Path(tmp) / "retained"
        source.write_bytes(raw)
        retained.write_bytes(source.read_bytes())
        source.unlink()

        recipient = selected["target"]
        delivery_grant = make_approval(selected, active=False)
        read_grant = {"active": True, "expires": 100, "recipient": copy.deepcopy(recipient), "locator": canonical(locator)}
        # Revoked delivery_grant blocks delivery, while active read_grant still reads retained bytes after source unlink.
        db_deliv = sqlite3.connect(Path(tmp) / "deliv.sqlite")
        init_db(db_deliv)
        expect("AUTH_GRANT", lambda: receive(db_deliv, vectors["selected"], delivery_grant, selected["actor"]))
        db_deliv.close()
        require(download(retained, locator, read_grant, recipient) == raw, "DOWNLOAD")

        expect("READ_DENIED", lambda: download(retained, locator, read_grant, selected["source"]))
        expect("READ_DENIED", lambda: download(retained, locator, {**read_grant, "active": False}, recipient))
        expect("READ_DENIED", lambda: download(retained, locator, read_grant, recipient, now=100))
        expect("READ_DENIED", lambda: download(retained, {**locator, "size_bytes": len(raw) + 1}, read_grant, recipient))

        # Truncated and tampered retained bytes under a matching read_grant both fail BYTES.
        retained.write_bytes(raw[:-1])
        expect("BYTES", lambda: download(retained, locator, read_grant, recipient))
        retained.write_bytes(raw + b"tamper")
        expect("BYTES", lambda: download(retained, locator, read_grant, recipient))

        # Symlink, directory, and >5 MiB file rejected by download() and verify_downloaded().
        retained.write_bytes(raw)
        sym = Path(tmp) / "retained_link"
        sym.symlink_to(retained)
        subdir = Path(tmp) / "retained_dir"
        subdir.mkdir()
        oversized = Path(tmp) / "oversized.bin"
        oversized.write_bytes(b"a" * (MAX_FILE_BYTES + 1))
        expect("BYTES", lambda: download(sym, locator, read_grant, recipient))
        expect("BYTES", lambda: download(subdir, locator, read_grant, recipient))
        expect("BYTES", lambda: download(oversized, locator, read_grant, recipient))
        expect("DOWNLOADED_BYTES", lambda: verify_downloaded(vectors, sym))
        expect("DOWNLOADED_BYTES", lambda: verify_downloaded(vectors, subdir))
        expect("DOWNLOADED_BYTES", lambda: verify_downloaded(vectors, oversized))

        # Oversized and symlinked vector files rejected by load_vectors().
        big_vec = Path(tmp) / "big_vectors.json"
        big_vec.write_bytes(b" " * (MAX_VECTOR_BYTES + 1))
        expect("RESEARCH_SIZE", lambda: load_vectors(big_vec))
        small_vec = Path(tmp) / "small_vectors.json"
        small_vec.write_text("{}", encoding="utf-8")
        vec_link = Path(tmp) / "vec_link.json"
        vec_link.symlink_to(small_vec)
        expect("RESEARCH_SIZE", lambda: load_vectors(vec_link))

    print("PASS: four wire records; restart/original/conflict; scope and expiry; selected offline bytes and read denials (synthetic)")


def verify_downloaded(vectors, path):
    selected = verify(vectors["selected"])["payload"]["input"]
    candidate = verify(vectors["candidate"])["payload"]["candidate"]["source"]
    require(candidate == selected, "SELECTION")
    raw = read_regular_bounded(path, MAX_FILE_BYTES, "DOWNLOADED_BYTES")
    require(len(raw) == selected["size_bytes"] and sha(raw) == selected["sha256"], "DOWNLOADED_BYTES")
    require(raw == vectors["bytes"].encode("utf-8"), "DOWNLOADED_BYTES")
    print("PASS: independently read and hashed retained adapter bytes (synthetic)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("vectors", type=Path)
    parser.add_argument("--downloaded", type=Path, help="Explicit retained synthetic adapter output")
    args = parser.parse_args()
    vectors = load_vectors(args.vectors)
    run(vectors)
    if args.downloaded is not None:
        verify_downloaded(vectors, args.downloaded)
