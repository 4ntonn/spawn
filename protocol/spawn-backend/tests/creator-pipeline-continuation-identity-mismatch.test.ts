import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DomainError, hash, type SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import {
  creatorContinuations,
  recordCreatorContinuationFailure,
  type CreatorContinuation,
} from "../src/core/creator-pipeline-continuation";

function makeDb(): { db: DatabaseSync; sql: SqlLike } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0) {
        return stmt.all(...(params as never[])) as T[];
      }
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  return { db, sql };
}

const SCOPE = { owner_id: "owner-1", project_id: "proj-1" };
const SESSION = {
  session_ref: "session-1",
  session_epoch: 1,
  scope: SCOPE,
  expires_at_ms: 9_000,
};

function baseRun() {
  return {
    run_id: "run-1",
    room_id: "room-1",
    pipeline_id: "pipe-1",
    progression: "automatic",
    state: "running",
    nodes: [{ state: "running" }],
    revision: 1,
    updated_at: "2026-12-01T00:00:00.000Z",
    automation: { state: "ready", next_attempt_at: 1_000 },
  };
}

// Seed a matching run, then rewrite the stored body the way a retained row
// written before put() refused an identity mismatch would look: the body
// hash still matches the body, only the body's ids disagree with the
// schedule/record rows keyed by run-1/room-1.
function seedMismatched(
  sql: SqlLike,
  db: DatabaseSync,
  runOverrides: Record<string, unknown>,
) {
  const records = new CreatorPipelineRecords(sql, SCOPE);
  const run = baseRun();
  records.put("run", "room-1", "run-1", {
    run,
    continuation_session: SESSION,
  });
  const payload = {
    run: { ...run, ...runOverrides },
    continuation_session: SESSION,
  };
  db.prepare(
    "UPDATE creator_records SET body=?, body_hash=? WHERE kind='run' AND id='run-1'",
  ).run(JSON.stringify(payload), hash(payload));
}

const ORIGINAL: CreatorContinuation = {
  run_id: "run-1",
  room_id: "room-1",
  session: SESSION,
  next_at: 1_000,
};

describe("creator-pipeline-continuation stored identity mismatch", () => {
  it("a matching retained row still delivers and records failures", () => {
    const { db, sql } = makeDb();
    try {
      seedMismatched(sql, db, {});
      const due = creatorContinuations(sql, SCOPE, 2_000);
      expect(due).toHaveLength(1);
      expect(due[0]).toMatchObject({ run_id: "run-1", room_id: "room-1" });
      recordCreatorContinuationFailure(
        sql,
        SCOPE,
        ORIGINAL,
        { code: "TEMPORARY" },
        2_000,
      );
      const row = db
        .prepare(
          "SELECT due_at, attempts FROM creator_run_continuations WHERE run_id='run-1'",
        )
        .get() as { due_at: number; attempts: number };
      expect(row).toMatchObject({ due_at: 32_000, attempts: 1 });
    } finally {
      db.close();
    }
  });

  for (const [label, overrides] of [
    ["run_id", { run_id: "run-other" }],
    ["room_id", { room_id: "room-other" }],
  ] as const) {
    it(`creatorContinuations fails closed when the body ${label} differs from its row`, () => {
      const { db, sql } = makeDb();
      try {
        seedMismatched(sql, db, overrides);
        let caught: unknown;
        try {
          creatorContinuations(sql, SCOPE, 2_000);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect(caught).toMatchObject({
          code: "CREATOR_RECORD_CORRUPT",
          status: 500,
        });
      } finally {
        db.close();
      }
    });

    it(`recordCreatorContinuationFailure fails closed when the body ${label} differs from its row`, () => {
      const { db, sql } = makeDb();
      try {
        seedMismatched(sql, db, overrides);
        let caught: unknown;
        try {
          recordCreatorContinuationFailure(
            sql,
            SCOPE,
            ORIGINAL,
            { code: "TEMPORARY" },
            2_000,
          );
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(DomainError);
        expect(caught).toMatchObject({
          code: "CREATOR_RECORD_CORRUPT",
          status: 500,
        });
        // Nothing was rescheduled or rewritten under either identity.
        const row = db
          .prepare(
            "SELECT due_at, attempts FROM creator_run_continuations WHERE run_id='run-1'",
          )
          .get() as { due_at: number; attempts: number };
        expect(row).toMatchObject({ due_at: 1_000, attempts: 0 });
      } finally {
        db.close();
      }
    });
  }

  it("refuses incomplete row identity and explicit mismatches, delivers a full matching projection", () => {
    // The due query always projects schedule_run_id/record_room, for
    // legacy records too, so a row source that omits either column (or
    // names a different run or room) has not established the body's
    // identity and must fail closed; only the full matching projection
    // delivers.
    const payload = { run: baseRun(), continuation_session: SESSION };
    const fakeSql = (identity: Record<string, unknown>): SqlLike => ({
      exec(query: string) {
        if (query.includes("sqlite_master")) return [{ 1: 1 }] as never;
        if (query.startsWith("SELECT r.body,r.body_hash,c.due_at"))
          return [
            {
              body: JSON.stringify(payload),
              body_hash: hash(payload),
              due_at: 1_000,
              attempts: 0,
              ...identity,
            },
          ] as never;
        return [] as never;
      },
    });
    expect(
      creatorContinuations(
        fakeSql({ schedule_run_id: "run-1", record_room: "room-1" }),
        SCOPE,
        2_000,
      ),
    ).toHaveLength(1);
    for (const identity of [
      {},
      { schedule_run_id: "run-1" },
      { record_room: "room-1" },
      { schedule_run_id: null, record_room: "room-1" },
      { schedule_run_id: "run-1", record_room: null },
      { schedule_run_id: "run-other", record_room: "room-1" },
      { schedule_run_id: "run-1", record_room: "room-other" },
    ]) {
      let caught: unknown;
      try {
        creatorContinuations(fakeSql(identity), SCOPE, 2_000);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect(caught).toMatchObject({
        code: "CREATOR_RECORD_CORRUPT",
        status: 500,
      });
    }
  });
});
