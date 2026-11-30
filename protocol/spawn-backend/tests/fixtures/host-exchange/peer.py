"""Independent Python consumer of exported SPAWN v1 synthetic exchange vectors.

No network, credentials, native storage, inference or authoritative effects.
"""
import argparse
import copy
import hashlib
import json
import re
import sqlite3
import tempfile
from pathlib import Path

VERSION = "spawn.research.exchange.v1"
BOUND = 32768
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}")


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


def original_scope(e):
    return canonical({"version": VERSION, "assignment": e["assignment"], "source": e["source"],
                      "principal_ref": e["actor"]["principal_ref"], "original_key": e["original_key"]})


def verify(record):
    e = record["envelope"]
    require(e["version"] == VERSION, "RESEARCH_VERSION")
    require(e["payload_sha256"] == digest(e["payload"]), "RESEARCH_PAYLOAD_DIGEST")
    require(record["envelope_sha256"] == digest(e), "RESEARCH_ENVELOPE_DIGEST")
    require(record["original_scope"] == original_scope(e), "RESEARCH_ORIGINAL_SCOPE")
    return e


def binding(e):
    return canonical({k: e[k] for k in ("actor", "assignment", "source", "target", "grant", "disclosure", "payload_sha256")})


def receive(db, record, approval, actor, now=10):
    """Synthetic peer replay check only; authority comes from the fixture, not the envelope."""
    e = verify(record)
    require(approval["active"] and e["expires_at_ms"] > now, "AUTH_GRANT")
    require(actor == e["actor"], "AUTH_ACTOR")
    require(approval["binding"] == binding(e), "AUTH_SCOPE")
    key, fingerprint = original_scope(e), digest(e)
    with db:
        row = db.execute("SELECT fingerprint, receipt FROM originals WHERE scope=?", (key,)).fetchone()
        if row:
            require(row[0] == fingerprint, "ORIGINAL_CONFLICT")
            return row[1]
        receipt = canonical({"message_id": e["message_id"], "hash": fingerprint, "transport": "synthetic"})
        db.execute("INSERT INTO originals VALUES (?, ?, ?)", (key, fingerprint, receipt))
        return receipt


def download(retained, locator, grant, recipient, now=10):
    require(grant["active"] and grant["expires"] > now and grant["recipient"] == recipient
            and grant["locator"] == canonical(locator), "READ_DENIED")
    raw = retained.read_bytes()
    require(sha(raw) == locator["sha256"] and len(raw) == locator["size_bytes"], "BYTES")
    return raw


def expect(code, fn):
    try:
        fn()
    except Rejected as exc:
        require(str(exc) == code, "WRONG_REJECTION: " + str(exc))
        return
    raise Rejected("EXPECTED_REJECTION: " + code)


def run(vectors):
    for key in ("candidate", "selected", "original", "changed"):
        verify(vectors[key])
    e = vectors["original"]["envelope"]
    changed = vectors["changed"]
    approval = {"active": True, "binding": binding(e)}
    require(original_scope(e) == original_scope(changed["envelope"]), "SCOPE_PARITY")
    with tempfile.TemporaryDirectory() as tmp:
        dbpath = Path(tmp) / "peer.sqlite"
        db = sqlite3.connect(dbpath)
        db.execute("CREATE TABLE originals (scope TEXT PRIMARY KEY, fingerprint TEXT, receipt TEXT)")
        first = receive(db, vectors["original"], approval, e["actor"])
        db.close()
        with sqlite3.connect(dbpath) as db:
            require(receive(db, vectors["original"], approval, e["actor"]) == first, "REPLAY")
            expect("ORIGINAL_CONFLICT", lambda: receive(db, changed, approval, e["actor"]))
            expect("AUTH_GRANT", lambda: receive(db, vectors["original"], {**approval, "active": False}, e["actor"]))
            expect("AUTH_GRANT", lambda: receive(db, vectors["original"], approval, e["actor"], now=1000))
            expect("AUTH_ACTOR", lambda: receive(db, vectors["original"], approval, {**e["actor"], "agent_ref": "other"}))
            expect("AUTH_SCOPE", lambda: receive(db, vectors["original"], {**approval, "binding": "changed"}, e["actor"]))
            require(db.execute("SELECT COUNT(*) FROM originals").fetchone()[0] == 1, "DUPLICATE_EFFECT")
        db.close()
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
        grant = {"active": True, "expires": 100, "recipient": copy.deepcopy(recipient), "locator": canonical(locator)}
        require(download(retained, locator, grant, recipient) == raw, "DOWNLOAD")
        expect("READ_DENIED", lambda: download(retained, locator, grant, selected["source"]))
        expect("READ_DENIED", lambda: download(retained, locator, {**grant, "active": False}, recipient))
        expect("READ_DENIED", lambda: download(retained, locator, grant, recipient, now=100))
        expect("READ_DENIED", lambda: download(retained, {**locator, "size_bytes": len(raw)+1}, grant, recipient))
        retained.write_bytes(raw + b"tamper")
        expect("BYTES", lambda: download(retained, locator, grant, recipient))
    print("PASS: four wire records; restart/original/conflict; scope and expiry; selected offline bytes and read denials (synthetic)")


def verify_downloaded(vectors, path):
    selected = verify(vectors["selected"])["payload"]["input"]
    candidate = verify(vectors["candidate"])["payload"]["candidate"]["source"]
    require(candidate == selected, "SELECTION")
    with Path(path).open("rb") as stream:
        raw = stream.read(5 * 1024 * 1024 + 1)
    require(len(raw) == selected["size_bytes"] and sha(raw) == selected["sha256"], "DOWNLOADED_BYTES")
    require(raw == vectors["bytes"].encode("utf-8"), "DOWNLOADED_BYTES")
    print("PASS: independently read and hashed retained adapter bytes (synthetic)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("vectors", type=Path)
    parser.add_argument("--downloaded", type=Path, help="Explicit retained synthetic adapter output")
    args = parser.parse_args()
    vectors = json.loads(args.vectors.read_text(encoding="utf-8"))
    run(vectors)
    if args.downloaded is not None:
        verify_downloaded(vectors, args.downloaded)
