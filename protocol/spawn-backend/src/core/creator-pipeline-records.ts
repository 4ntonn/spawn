import { assert, bytes, DomainError, hash, rows, type SqlLike } from "../common";

export const CREATOR_RETENTION = {
  activeRuns: 100,
  activeReviews: 100,
  activeProposals: 50,
  archiveBytes: 128 * 1024 * 1024,
  historyPage: 25,
  historyPageMax: 50,
} as const;

// Same blank-rendering set as providerDisplaySchema's hasVisibleContent:
// trim() removes none of U+2800/U+200B/U+115F/U+0085, so a pipeline_id of
// only those characters names no pipeline a reader can see.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\u115F\p{White_Space}\p{Cc}\p{Cf}\p{Mn}\p{Me}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const hasVisibleContent = (value: string): boolean =>
  value.replace(BLANK_RENDERING, "").trim().length > 0;

type Scope = { owner_id: string; project_id: string };
type RecordRow = { body: string; body_hash: string };

function serializeRecord(
  value: unknown,
  rejectNonFiniteNextAttempt: boolean,
): { body: string; snapshot: Record<string, unknown>; bodyHash: string } {
  let body: string | undefined;
  try {
    body = JSON.stringify(
      value,
      rejectNonFiniteNextAttempt
        ? (key, item) => {
            if (
              key === "next_attempt_at" &&
              typeof item === "number" &&
              !Number.isFinite(item)
            ) {
              throw new DomainError("CREATOR_RECORD_INVALID", 422);
            }
            return item;
          }
        : undefined,
    );
  } catch (error) {
    if (error instanceof DomainError) throw error;
    throw new DomainError("CREATOR_RECORD_INVALID", 422);
  }
  assert(typeof body === "string", "CREATOR_RECORD_INVALID", 422);
  // A body past the canonical-JSON budget in common.ts (2_097_152) can
  // never be hashed; reject it typed instead of letting hash() leak a
  // raw TypeError, and before paying for the parse.
  assert(body.length <= 2_097_152, "CREATOR_RECORD_INVALID", 422);
  const snapshot = JSON.parse(body) as unknown;
  assert(
    snapshot !== null && typeof snapshot === "object" && !Array.isArray(snapshot),
    "CREATOR_RECORD_INVALID",
    422,
  );
  let bodyHash: string;
  try {
    bodyHash = hash(snapshot);
  } catch (error) {
    // Canonical escaping can overflow the budget even under the body cap.
    if (error instanceof TypeError)
      throw new DomainError("CREATOR_RECORD_INVALID", 422);
    throw error;
  }
  return {
    body,
    snapshot: snapshot as Record<string, unknown>,
    bodyHash,
  };
}

function validateRunRecord(
  snapshot: Record<string, unknown>,
  id: string,
  room: string,
): { pipeline_id: string; automation?: { next_attempt_at?: number | null } } {
  const candidate = snapshot.run;
  assert(
    candidate !== null &&
      typeof candidate === "object" &&
      !Array.isArray(candidate),
    "CREATOR_RECORD_INVALID",
    422,
  );
  const run = candidate as {
    run_id?: unknown;
    room_id?: unknown;
    pipeline_id?: unknown;
    state?: unknown;
    cancellation_pending?: unknown;
    automation?: { state?: unknown; next_attempt_at?: unknown };
  };
  assert(
    run.run_id === undefined || run.run_id === id,
    "CREATOR_RECORD_INVALID",
    422,
  );
  // Same binding for the room: the record and its continuation schedule
  // row are keyed by the storage room, and the continuation reader fails
  // closed when the body names a different room -- admitting such a body
  // here would schedule a poison row that blocks the whole due batch.
  // A missing room_id stays accepted, like a missing run_id above.
  assert(
    run.room_id === undefined || run.room_id === room,
    "CREATOR_RECORD_INVALID",
    422,
  );
  assert(
    typeof run.pipeline_id === "string" && hasVisibleContent(run.pipeline_id),
    "CREATOR_RECORD_INVALID",
    422,
  );
  const next = run.automation?.next_attempt_at;
  assert(
    next === undefined ||
      next === null ||
      // The schema requires a positive integer (.positive()): 0 is not a valid next attempt.
      (typeof next === "number" && Number.isSafeInteger(next) && next > 0),
    "CREATOR_RECORD_INVALID",
    422,
  );
  // Fresh write admission: a settled run must not be newly scheduled.
  // Retained legacy bodies already carrying a timestamp are not rewritten
  // here -- read() and the continuation repair preserve them while
  // removing the due row. A pending cancellation's retry stays schedulable.
  assert(
    !(
      (run.state === "completed" ||
        run.state === "failed" ||
        run.state === "cancelled") &&
      run.cancellation_pending !== true &&
      typeof next === "number"
    ),
    "CREATOR_RECORD_INVALID",
    422,
  );
// Fresh write admission: only "ready" automation carries a next
  // attempt. The continuation writer stores blocked_authority,
  // blocked_review and outcome_unknown with next_attempt_at null and
  // deletes the schedule row, and "finished" is the settled default;
  // put() below schedules purely from the timestamp, so admitting one
  // of those states with a timestamp would resurrect due work the
  // automation state says must not run. Retained bodies stay readable.
  assert(
    !(
      typeof next === "number" &&
      (run.automation?.state === "blocked_authority" ||
        run.automation?.state === "blocked_review" ||
        run.automation?.state === "outcome_unknown" ||
        run.automation?.state === "finished")
    ),
    "CREATOR_RECORD_INVALID",
    422,
  );
  return run as {
    pipeline_id: string;
    automation?: { next_attempt_at?: number | null };
  };
}

export class CreatorPipelineRecords {
  constructor(
    private readonly sql: SqlLike,
    private readonly scope: Scope,
    private readonly archiveBytes = CREATOR_RETENTION.archiveBytes as number,
  ) {
    assert(
      Number.isSafeInteger(archiveBytes) && archiveBytes >= 0,
      "CREATOR_RETENTION_INVALID",
      500,
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,PRIMARY KEY(kind,id))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_records_scope ON creator_records(kind,owner,project,room)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_record_archive(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,archived_at TEXT NOT NULL,evidence_bytes INTEGER NOT NULL,PRIMARY KEY(kind,id))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_archive_usage(owner TEXT NOT NULL,project TEXT NOT NULL,bytes INTEGER NOT NULL,PRIMARY KEY(owner,project))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_run_index(sequence INTEGER PRIMARY KEY AUTOINCREMENT,run_id TEXT NOT NULL UNIQUE,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,pipeline TEXT NOT NULL,archived INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_run_history ON creator_run_index(owner,project,room,pipeline,sequence)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_run_active ON creator_run_index(owner,project,room,pipeline,archived,sequence)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_storage_migrations(name TEXT PRIMARY KEY)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS creator_run_continuations(run_id TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,due_at INTEGER NOT NULL,lease_until INTEGER NOT NULL DEFAULT 0,attempts INTEGER NOT NULL DEFAULT 0)",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS creator_continuation_due ON creator_run_continuations(owner,project,due_at)",
    );
    if (
      !rows(
        sql,
        "SELECT 1 FROM creator_storage_migrations WHERE name='run-index-v1'",
      ).length
    ) {
      const legacyRuns = rows<{
        id: string;
        owner: string;
        project: string;
        room: string;
        body: string;
        body_hash: string;
      }>(
        sql,
        "SELECT id,owner,project,room,body,body_hash FROM creator_records WHERE kind='run' ORDER BY rowid",
      );
      const parsed: {
        id: string;
        owner: string;
        project: string;
        room: string;
        pipeline: string;
      }[] = [];
      for (const row of legacyRuns) {
        let value: unknown;
        try {
          value = JSON.parse(row.body);
        } catch {
          throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
        }
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
          throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
        }
        assert(hash(value) === row.body_hash, "CREATOR_RECORD_CORRUPT", 500);
        const pipeline = (value as { run?: { pipeline_id?: unknown } }).run
          ?.pipeline_id;
        assert(
          typeof pipeline === "string" && pipeline.length > 0,
          "CREATOR_RECORD_CORRUPT",
          500,
        );
        parsed.push({
          id: row.id,
          owner: row.owner,
          project: row.project,
          room: row.room,
          pipeline,
        });
      }
      for (const item of parsed) {
        sql.exec(
          "INSERT OR IGNORE INTO creator_run_index(run_id,owner,project,room,pipeline,archived) VALUES(?,?,?,?,?,0)",
          item.id,
          item.owner,
          item.project,
          item.room,
          item.pipeline,
        );
      }
      sql.exec("INSERT INTO creator_storage_migrations VALUES('run-index-v1')");
    }
  }

  read<T>(kind: string, room: string, id: string): T {
    const row = rows<RecordRow>(
      this.sql,
      "SELECT body,body_hash FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=? UNION ALL SELECT body,body_hash FROM creator_record_archive WHERE kind=? AND id=? AND owner=? AND project=? AND room=? LIMIT 1",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    )[0];
    assert(row, "NOT_FOUND", 404);
    let value: T;
    try {
      value = JSON.parse(row.body) as T;
    } catch {
      throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new DomainError("CREATOR_RECORD_CORRUPT", 500);
    }
    assert(hash(value) === row.body_hash, "CREATOR_RECORD_CORRUPT", 500);
    return value;
  }

  private assertSlot(kind: string, room: string, id: string) {
    const existing = rows<{ owner: string; project: string; room: string }>(
      this.sql, "SELECT owner,project,room FROM creator_records WHERE kind=? AND id=?",
      kind, id,
    )[0];
    assert(!existing || (existing.owner === this.scope.owner_id &&
      existing.project === this.scope.project_id && existing.room === room),
      "CREATOR_RECORD_SCOPE_CONFLICT", 409);
  }

  put(kind: string, room: string, id: string, value: unknown) {
    // A conditional SQL upsert alone is insufficient: a colliding foreign
    // run ID must not reach the globally keyed index or continuation rows.
    // The body's own run_id must also be the storage id: continuations
    // report the run_id from the body while the tables are keyed by the
    // storage id, so a mismatch makes failure recording silently no-op
    // (it looks the record up by the body's run_id and finds nothing).
    // A missing run_id stays accepted: legacy rows predate the field, and
    // the continuation reader already fails closed on those.
    const { body, snapshot, bodyHash } = serializeRecord(value, kind === "run");
    const runRecord = kind === "run" ? validateRunRecord(snapshot, id, room) : undefined;
    this.assertSlot(kind, room, id);
    if (runRecord) {
      const indexed = rows<{ owner: string; project: string; room: string; pipeline: string }>(
        this.sql, "SELECT owner,project,room,pipeline FROM creator_run_index WHERE run_id=?", id,
      )[0];
      const continuation = rows<{ owner: string; project: string }>(
        this.sql, "SELECT owner,project FROM creator_run_continuations WHERE run_id=?", id,
      )[0];
      assert((!indexed || (indexed.owner === this.scope.owner_id &&
        indexed.project === this.scope.project_id && indexed.room === room && indexed.pipeline === runRecord.pipeline_id)) &&
        (!continuation || (continuation.owner === this.scope.owner_id && continuation.project === this.scope.project_id)),
        "CREATOR_RECORD_SCOPE_CONFLICT", 409);
    }
    assert(
      !rows(
        this.sql,
        "SELECT 1 FROM creator_record_archive WHERE kind=? AND id=?",
        kind,
        id,
      ).length,
      "CREATOR_RECORD_ARCHIVED",
      409,
    );
    this.sql.exec(
      "INSERT INTO creator_records VALUES(?,?,?,?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET body=excluded.body,body_hash=excluded.body_hash WHERE creator_records.owner=excluded.owner AND creator_records.project=excluded.project AND creator_records.room=excluded.room",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      body,
      bodyHash,
    );
    if (runRecord) {
      this.sql.exec(
        "INSERT OR IGNORE INTO creator_run_index(run_id,owner,project,room,pipeline) VALUES(?,?,?,?,?)",
        id,
        this.scope.owner_id,
        this.scope.project_id,
        room,
        runRecord.pipeline_id,
      );
      const next = runRecord.automation?.next_attempt_at;
      if (typeof next === "number")
        this.sql.exec(
          "INSERT INTO creator_run_continuations(run_id,owner,project,due_at) VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET due_at=excluded.due_at WHERE creator_run_continuations.owner=excluded.owner AND creator_run_continuations.project=excluded.project",
          id,
          this.scope.owner_id,
          this.scope.project_id,
          next,
        );
      else
        this.sql.exec(
          "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
          id,
          this.scope.owner_id,
          this.scope.project_id,
        );
    }
  }

  all<T>(kind: string, room: string, limit = 100): T[] {
    assert(
      Number.isSafeInteger(limit) && limit > 0,
      "CREATOR_RETENTION_INVALID",
      422,
    );
    return rows<{ id: string }>(
      this.sql,
      "SELECT id FROM creator_records WHERE kind=? AND owner=? AND project=? AND room=? ORDER BY rowid DESC LIMIT ?",
      kind,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      limit,
    ).map((row) => this.read<T>(kind, room, row.id));
  }

  retentionRuns<T>(room: string): T[] {
    return rows<{ id: string; room: string }>(
      this.sql,
      "SELECT id,room FROM creator_records WHERE kind='run' AND owner=? AND project=? AND (room=? OR CASE WHEN json_valid(body) THEN json_extract(body,'$.run.shared_budget_id') IS NOT NULL AND json_extract(body,'$.run.state')<>'running' ELSE 1 END) ORDER BY rowid LIMIT 200",
      this.scope.owner_id,
      this.scope.project_id,
      room,
    ).map((row) => this.read<T>("run", row.room, row.id));
  }
  retentionProposals<T>(): T[] {
    return rows<{ id: string; room: string }>(
      this.sql,
      "SELECT id,room FROM creator_records WHERE kind='proposal' AND owner=? AND project=? ORDER BY rowid LIMIT 50",
      this.scope.owner_id,
      this.scope.project_id,
    ).map((row) => this.read<T>("proposal", row.room, row.id));
  }
  count(kind: string, room: string): number {
    return Number(
      rows<{ count: number }>(
        this.sql,
        "SELECT COUNT(*) AS count FROM creator_records WHERE kind=? AND owner=? AND project=? AND room=?",
        kind,
        this.scope.owner_id,
        this.scope.project_id,
        room,
      )[0].count,
    );
  }

  runs<T>(room: string, pipeline: string): T[] {
    return rows<{ run_id: string }>(
      this.sql,
      "SELECT run_id FROM creator_run_index WHERE owner=? AND project=? AND room=? AND pipeline=? AND archived=0 ORDER BY sequence DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      pipeline,
      CREATOR_RETENTION.activeRuns,
    ).map((row) => this.read<T>("run", room, row.run_id));
  }

  history<T>(
    room: string,
    pipeline: string,
    input: { cursor?: string; limit?: number },
  ) {
    const limit = input.limit ?? CREATOR_RETENTION.historyPage;
    assert(
      Number.isSafeInteger(limit) &&
        limit > 0 &&
        limit <= CREATOR_RETENTION.historyPageMax,
      "CREATOR_HISTORY_INVALID",
      422,
    );
    const binding = hash({ ...this.scope, room, pipeline }).slice(7, 31);
    let before = Number.MAX_SAFE_INTEGER;
    if (input.cursor) {
      const cursor = /^([1-9][0-9]{0,15}):([a-f0-9]{24})$/.exec(input.cursor);
      assert(
        cursor &&
          cursor[2] === binding &&
          Number.isSafeInteger(Number(cursor[1])),
        "CREATOR_HISTORY_INVALID",
        422,
      );
      before = Number(cursor[1]);
    }
    const found = rows<{ run_id: string; sequence: number }>(
      this.sql,
      "SELECT run_id,sequence FROM creator_run_index WHERE owner=? AND project=? AND room=? AND pipeline=? AND sequence<? ORDER BY sequence DESC LIMIT ?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      pipeline,
      before,
      limit + 1,
    );
    const page = found.slice(0, limit);
    return {
      runs: page.map((row) => this.read<T>("run", room, row.run_id)),
      next_cursor:
        found.length > limit
          ? `${page[page.length - 1].sequence}:${binding}`
          : null,
    };
  }

  pruneReviews(room: string, now: number) {
    assert(
      Number.isSafeInteger(now) && now > 0,
      "CREATOR_RETENTION_INVALID",
      422,
    );
    assert(
      !rows(
        this.sql,
        "SELECT 1 FROM creator_records WHERE kind='review' AND owner=? AND project=? AND room=? AND NOT json_valid(body) LIMIT 1",
        this.scope.owner_id,
        this.scope.project_id,
        room,
      ).length,
      "CREATOR_RECORD_CORRUPT",
      500,
    );
    this.sql.exec(
      "DELETE FROM creator_records WHERE kind='review' AND owner=? AND project=? AND room=? AND json_valid(body) AND json_extract(body,'$.expires_at')<=?",
      this.scope.owner_id,
      this.scope.project_id,
      room,
      now,
    );
  }

  archive(
    kind: "run" | "proposal" | "planning_goal",
    room: string,
    id: string,
    value: unknown,
    at: string,
    retainedEvidenceBytes = 0,
  ) {
    this.assertSlot(kind, room, id);
    assert(
      !rows(
        this.sql,
        "SELECT 1 FROM creator_record_archive WHERE kind=? AND id=?",
        kind,
        id,
      ).length,
      "CREATOR_RECORD_ARCHIVED",
      409,
    );
    let indexedPipeline: string | undefined;
    if (kind === "run") {
      const indexed = rows<{ owner: string; project: string; room: string; pipeline: string }>(
        this.sql, "SELECT owner,project,room,pipeline FROM creator_run_index WHERE run_id=?", id,
      )[0];
      assert(indexed && indexed.owner === this.scope.owner_id &&
        indexed.project === this.scope.project_id && indexed.room === room,
        "CREATOR_RECORD_SCOPE_CONFLICT", 409);
      indexedPipeline = indexed.pipeline;
    }
    // Archive moves a stored record: a never-stored id must not gain an
    // archive row that read() would later return as if it had been stored.
    // Runs already prove existence through the run-index check above; this
    // covers proposal and planning_goal, which have no index.
    const live = rows<{ id: string }>(
      this.sql,
      "SELECT id FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=?",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    )[0];
    assert(live, "NOT_FOUND", 404);
    const { body, snapshot, bodyHash } = serializeRecord(value, kind === "run");
    // Same guard as put(): an archived run body must remain a valid run record
    // matching both its storage id and its indexed pipeline.
    if (kind === "run") {
      const runRecord = validateRunRecord(snapshot, id, room);
      assert(
        runRecord.pipeline_id === indexedPipeline,
        "CREATOR_RECORD_SCOPE_CONFLICT",
        409,
      );
    }
    assert(
      Number.isSafeInteger(retainedEvidenceBytes) && retainedEvidenceBytes >= 0,
      "CREATOR_ARCHIVE_CAPACITY",
      409,
    );
    const size = bytes(body) + retainedEvidenceBytes;
    const rawUsage = rows<{ bytes: unknown }>(
      this.sql,
      "SELECT bytes FROM creator_archive_usage WHERE owner=? AND project=?",
      this.scope.owner_id,
      this.scope.project_id,
    )[0]?.bytes;
    const usage = rawUsage === undefined ? 0 : rawUsage;
    assert(
      typeof usage === "number" && Number.isSafeInteger(usage) && usage >= 0,
      "CREATOR_RECORD_CORRUPT",
      500,
    );
    assert(
      Number.isSafeInteger(size) &&
        size > 0 &&
        Number.isSafeInteger(usage + size) &&
        usage + size <= this.archiveBytes,
      "CREATOR_ARCHIVE_CAPACITY",
      409,
    );
    this.sql.exec(
      "INSERT INTO creator_record_archive VALUES(?,?,?,?,?,?,?,?,?)",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
      body,
      bodyHash,
      at,
      size,
    );
    this.sql.exec(
      "INSERT INTO creator_archive_usage VALUES(?,?,?) ON CONFLICT(owner,project) DO UPDATE SET bytes=excluded.bytes",
      this.scope.owner_id,
      this.scope.project_id,
      usage + size,
    );
    this.sql.exec(
      "DELETE FROM creator_records WHERE kind=? AND id=? AND owner=? AND project=? AND room=?",
      kind,
      id,
      this.scope.owner_id,
      this.scope.project_id,
      room,
    );
    if (kind === "run")
      this.sql.exec(
        "UPDATE creator_run_index SET archived=1 WHERE run_id=? AND owner=? AND project=?",
        id,
        this.scope.owner_id,
        this.scope.project_id,
      );
    if (kind === "run")
      this.sql.exec(
        "DELETE FROM creator_run_continuations WHERE run_id=? AND owner=? AND project=?",
        id,
        this.scope.owner_id,
        this.scope.project_id,
      );
  }
}
