import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DomainError, hash, type SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import { creatorContinuations } from "../src/core/creator-pipeline-continuation";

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
const VALID_SESSION = {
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
    nodes: [],
    revision: 1,
    updated_at: "2026-12-01T00:00:00.000Z",
    automation: { state: "ready", next_attempt_at: 1_000 },
  };
}

function seedPayload(sql: SqlLike, db: DatabaseSync, payload: Record<string, unknown>) {
  const records = new CreatorPipelineRecords(sql, SCOPE);
  records.put("run", "room-1", "run-1", {
    run: baseRun(),
    continuation_session: VALID_SESSION,
  });
  db.prepare(
    "UPDATE creator_records SET body=?, body_hash=? WHERE kind='run' AND id='run-1'",
  ).run(JSON.stringify(payload), hash(payload));
}

describe("creatorContinuations: damaged stored continuation_session", () => {
  const damagedCases: Record<string, Record<string, unknown>> = {
    "missing continuation_session": { run: baseRun() },
    "null continuation_session": { run: baseRun(), continuation_session: null },
    "zero session_epoch": {
      run: baseRun(),
      continuation_session: { ...VALID_SESSION, session_epoch: 0 },
    },
    "extra unexpected field": {
      run: baseRun(),
      continuation_session: { ...VALID_SESSION, extra: true },
    },
  };

  for (const [label, payload] of Object.entries(damagedCases)) {
    it(`reports ${label} as CREATOR_RECORD_CORRUPT (500), not INVALID_SESSION_INPUT (422)`, () => {
      const { db, sql } = makeDb();
      try {
        seedPayload(sql, db, payload);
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
  }

  it("preserves CREATOR_CONTINUATION_SCOPE for a well-formed cross-scope session and returns valid continuations", () => {
    const { db, sql } = makeDb();
    try {
      seedPayload(sql, db, {
        run: baseRun(),
        continuation_session: {
          ...VALID_SESSION,
          scope: { owner_id: "owner-2", project_id: "proj-1" },
        },
      });
      expect(() => creatorContinuations(sql, SCOPE, 2_000)).toThrow(
        expect.objectContaining({
          code: "CREATOR_CONTINUATION_SCOPE",
          status: 500,
        }),
      );

      seedPayload(sql, db, {
        run: baseRun(),
        continuation_session: VALID_SESSION,
      });
      expect(creatorContinuations(sql, SCOPE, 2_000)).toEqual([
        {
          run_id: "run-1",
          room_id: "room-1",
          session: VALID_SESSION,
          next_at: 1_000,
          attempts: 0,
        },
      ]);
    } finally {
      db.close();
    }
  });
});
