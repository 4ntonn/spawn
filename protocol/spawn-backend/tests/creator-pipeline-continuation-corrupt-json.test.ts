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

const scope = { owner_id: "owner-1", project_id: "proj-1" };

function seedRun(sql: SqlLike): string {
  const records = new CreatorPipelineRecords(sql, scope);
  records.put("run", "room-1", "run-1", {
    run: {
      run_id: "run-1",
      room_id: "room-1",
      pipeline_id: "pipe-1",
      progression: "automatic",
      state: "running",
      nodes: [],
      revision: 1,
      updated_at: "2026-12-01T00:00:00.000Z",
      automation: { state: "ready", next_attempt_at: 1000 },
    },
  });
  return "run-1";
}

function corruptBody(db: DatabaseSync, runId: string): void {
  db.prepare("UPDATE creator_records SET body=? WHERE kind='run' AND id=?").run(
    "not-json{",
    runId,
  );
}

const session = {
  session_ref: "session-1",
  session_epoch: 1,
  scope,
  expires_at_ms: 9000,
} as CreatorContinuation["session"];

describe("creator-pipeline-continuation corrupt stored JSON", () => {
  it("creatorContinuations fails closed with CREATOR_RECORD_CORRUPT on corrupt run JSON", () => {
    const { db, sql } = makeDb();
    try {
      const runId = seedRun(sql);
      corruptBody(db, runId);
      expect(() => creatorContinuations(sql, scope, 2000)).toThrow(
        expect.objectContaining({
          code: "CREATOR_RECORD_CORRUPT",
          status: 500,
        }),
      );
      try {
        creatorContinuations(sql, scope, 2000);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect(error).not.toBeInstanceOf(SyntaxError);
      }
    } finally {
      db.close();
    }
  });

  it("recordCreatorContinuationFailure fails closed with CREATOR_RECORD_CORRUPT on corrupt run JSON", () => {
    const { db, sql } = makeDb();
    try {
      const runId = seedRun(sql);
      corruptBody(db, runId);
      const original: CreatorContinuation = {
        run_id: runId,
        room_id: "room-1",
        session,
        next_at: 1000,
      };
      expect(() =>
        recordCreatorContinuationFailure(sql, scope, original, new Error("boom"), 2000),
      ).toThrow(
        expect.objectContaining({
          code: "CREATOR_RECORD_CORRUPT",
          status: 500,
        }),
      );
      try {
        recordCreatorContinuationFailure(sql, scope, original, new Error("boom"), 2000);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(DomainError);
        expect(error).not.toBeInstanceOf(SyntaxError);
      }
    } finally {
      db.close();
    }
  });

  it("fails closed with CREATOR_RECORD_CORRUPT on hash-matching null or missing-run JSON rows", () => {
    for (const payload of [null, {}, { continuation_session: session, run: null }]) {
      const { db, sql } = makeDb();
      try {
        const runId = seedRun(sql);
        db.prepare("UPDATE creator_records SET body=?, body_hash=? WHERE kind='run' AND id=?").run(
          JSON.stringify(payload),
          hash(payload),
          runId,
        );
        expect(() => creatorContinuations(sql, scope, 2000)).toThrow(
          expect.objectContaining({
            code: "CREATOR_RECORD_CORRUPT",
            status: 500,
          }),
        );
        const original: CreatorContinuation = {
          run_id: runId,
          room_id: "room-1",
          session,
          next_at: 1000,
        };
        expect(() =>
          recordCreatorContinuationFailure(sql, scope, original, new Error("boom"), 2000),
        ).toThrow(
          expect.objectContaining({
            code: "CREATOR_RECORD_CORRUPT",
            status: 500,
          }),
        );
      } finally {
        db.close();
      }
    }
  });
});
