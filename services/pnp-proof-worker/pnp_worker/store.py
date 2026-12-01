import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

from .contracts import WorkerError, canonical, digest, intent_digest, utc_now


class Store:
    def __init__(self, path):
        self.path = str(path)
        with self.connection() as db:
            db.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS checks (
                    check_id TEXT PRIMARY KEY,
                    operation_id TEXT NOT NULL UNIQUE,
                    intent_sha256 TEXT NOT NULL UNIQUE,
                    manifest_sha256 TEXT NOT NULL,
                    candidate_sha256 TEXT NOT NULL,
                    request_json TEXT NOT NULL,
                    state TEXT NOT NULL CHECK(state IN ('queued','running','cancel_requested','completed','cancelled')),
                    created_at TEXT NOT NULL,
                    started_at TEXT,
                    deadline_at TEXT,
                    finished_at TEXT,
                    receipt_json TEXT,
                    prepared_json TEXT
                );
                CREATE TABLE IF NOT EXISTS qualifications (
                    profile_sha256 TEXT PRIMARY KEY,
                    check_id TEXT NOT NULL,
                    receipt_sha256 TEXT NOT NULL,
                    finished_at TEXT NOT NULL
                );
            """)
            if "prepared_json" not in {row[1] for row in db.execute("PRAGMA table_info(checks)")}:
                db.execute("ALTER TABLE checks ADD COLUMN prepared_json TEXT")

    @contextmanager
    def connection(self, transaction=False):
        db = sqlite3.connect(self.path, timeout=15, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA synchronous=FULL")
        db.execute("PRAGMA busy_timeout=15000")
        try:
            if transaction:
                db.execute("BEGIN IMMEDIATE")
            yield db
            if transaction:
                db.execute("COMMIT")
        except BaseException:
            if transaction:
                db.execute("ROLLBACK")
            raise
        finally:
            db.close()

    def create(self, request, queue_seconds, max_pending=8):
        intent = intent_digest(request)
        with self.connection(True) as db:
            existing = db.execute("SELECT * FROM checks WHERE operation_id=?", (request["operation_id"],)).fetchone()
            if existing:
                if existing["intent_sha256"] != intent:
                    raise WorkerError("operation_conflict", "This operation id already names different immutable inputs.", 409)
                return dict(existing)
            duplicate = db.execute("SELECT check_id FROM checks WHERE intent_sha256=?", (intent,)).fetchone()
            if duplicate:
                raise WorkerError("intent_already_bound", f"This immutable intent already belongs to check {duplicate['check_id']}; recover its original operation.", 409)
            pending = db.execute("SELECT count(*) FROM checks WHERE state IN ('queued','running','cancel_requested')").fetchone()[0]
            if pending >= max_pending:
                raise WorkerError("queue_full", "The bounded proof worker queue is full.", 429)
            created = utc_now()
            deadline = (datetime.fromisoformat(created.replace("Z", "+00:00")) + timedelta(seconds=queue_seconds)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
            db.execute("INSERT INTO checks (check_id,operation_id,intent_sha256,manifest_sha256,candidate_sha256,request_json,state,created_at,deadline_at) VALUES (?,?,?,?,?,?, 'queued', ?,?)", (
                intent, request["operation_id"], intent, request["manifest_sha256"], request["candidate_sha256"], canonical(request), created, deadline,
            ))
            return dict(db.execute("SELECT * FROM checks WHERE check_id=?", (intent,)).fetchone())

    def get(self, check_id=None, operation_id=None):
        with self.connection() as db:
            row = db.execute("SELECT * FROM checks WHERE " + ("check_id=?" if check_id else "operation_id=?"), (check_id or operation_id,)).fetchone()
            return dict(row) if row else None

    def pending(self):
        with self.connection() as db:
            # An admitted check owns the execution slot through confirmed cleanup.
            # Use SQLite insertion order for waiting rows, not a clock or hash tie.
            return [dict(row) for row in db.execute("""
                SELECT * FROM checks
                WHERE state IN ('queued','running','cancel_requested')
                ORDER BY started_at IS NULL, rowid
            """)]

    def start(self, check_id, seconds):
        now = datetime.now(timezone.utc)
        with self.connection(True) as db:
            db.execute("UPDATE checks SET state='running',started_at=?,deadline_at=? WHERE check_id=? AND state='queued'", (
                now.isoformat(timespec="milliseconds").replace("+00:00", "Z"), (now + timedelta(seconds=seconds)).isoformat(timespec="milliseconds").replace("+00:00", "Z"), check_id,
            ))
            return dict(db.execute("SELECT * FROM checks WHERE check_id=?", (check_id,)).fetchone())

    def request_cancel(self, check_id):
        with self.connection(True) as db:
            db.execute("UPDATE checks SET state='cancel_requested' WHERE check_id=? AND state IN ('queued','running')", (check_id,))
        return self.get(check_id)

    def cancel_original(self, check_id, request):
        intent = intent_digest(request)
        if check_id != intent:
            raise WorkerError("check_id_mismatch", "Cancellation must address the supplied original intent.", 409)
        with self.connection(True) as db:
            original = db.execute("SELECT * FROM checks WHERE operation_id=?", (request["operation_id"],)).fetchone()
            if original and original["intent_sha256"] != intent:
                raise WorkerError("operation_conflict", "This operation id already names different immutable inputs.", 409)
            if original is None:
                duplicate = db.execute("SELECT * FROM checks WHERE check_id=?", (check_id,)).fetchone()
                if duplicate:
                    raise WorkerError("intent_already_bound", f"This immutable intent already belongs to check {duplicate['check_id']}; recover its original operation.", 409)
                db.execute("INSERT INTO checks (check_id,operation_id,intent_sha256,manifest_sha256,candidate_sha256,request_json,state,created_at) VALUES (?,?,?,?,?,?,'cancel_requested',?)", (
                    check_id, request["operation_id"], intent, request["manifest_sha256"], request["candidate_sha256"], canonical(request), utc_now(),
                ))
            else:
                db.execute("UPDATE checks SET state='cancel_requested' WHERE check_id=? AND state IN ('queued','running')", (check_id,))
            return dict(db.execute("SELECT * FROM checks WHERE check_id=?", (check_id,)).fetchone())

    def prepare(self, check_id, receipt):
        with self.connection(True) as db:
            db.execute("UPDATE checks SET prepared_json=? WHERE check_id=? AND prepared_json IS NULL AND state NOT IN ('completed','cancelled')", (canonical(receipt), check_id))

    def finish(self, check_id, receipt):
        with self.connection(True) as db:
            row = db.execute("SELECT state FROM checks WHERE check_id=?", (check_id,)).fetchone()
            if row is None or row["state"] in ("completed", "cancelled"):
                return
            receipt = dict(receipt)
            receipt.pop("receipt_sha256", None)
            if row["state"] == "cancel_requested":
                receipt.update(verdict="cancelled", reason="Cancellation of the original operation was observed and its execution has stopped.")
            receipt["finished_at"] = utc_now()
            receipt["receipt_sha256"] = digest(receipt)
            state = "cancelled" if receipt["verdict"] == "cancelled" else "completed"
            db.execute("UPDATE checks SET state=?,finished_at=?,receipt_json=? WHERE check_id=?", (state, receipt["finished_at"], canonical(receipt), check_id))

    def qualify(self, profile_sha256, receipt):
        if receipt["verdict"] != "accepted" or receipt["execution"] != "isolated-official":
            raise WorkerError("qualification_failed", "Only a real isolated official acceptance can qualify a worker.")
        with self.connection(True) as db:
            db.execute("INSERT OR REPLACE INTO qualifications VALUES (?,?,?,?)", (profile_sha256, receipt["check_id"], receipt["receipt_sha256"], receipt["finished_at"]))

    def qualification(self, profile_sha256):
        with self.connection() as db:
            row = db.execute("SELECT check_id,receipt_sha256,finished_at FROM qualifications WHERE profile_sha256=?", (profile_sha256,)).fetchone()
            return dict(row) if row else None


def snapshot(job):
    request = json.loads(job["request_json"])
    return {
        "schema": "spawn.pnp.worker-snapshot.v1",
        **{key: job[key] for key in ("check_id", "operation_id", "intent_sha256", "manifest_sha256", "candidate_sha256", "state", "created_at", "started_at", "finished_at", "deadline_at")},
        "scope": request["manifest"]["scope"], "attempt_id": request["manifest"]["attempt_id"],
        "receipt": json.loads(job["receipt_json"]) if job["receipt_json"] else None,
    }
