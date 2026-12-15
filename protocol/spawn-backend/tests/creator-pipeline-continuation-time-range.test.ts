import { describe, expect, it } from "vitest";
import { DomainError, hash, type SqlLike } from "../src/common";
import {
  creatorContinuations,
  recordCreatorContinuationFailure,
  type CreatorContinuation,
} from "../src/core/creator-pipeline-continuation";

const SCOPE = { owner_id: "owner_a", project_id: "proj_a" };
const SESSION = {
  session_ref: "sess_a",
  session_epoch: 1,
  scope: SCOPE,
  expires_at_ms: 999_999_999,
};
const CONTINUATION: CreatorContinuation = {
  run_id: "run_a",
  room_id: "room_a",
  session: SESSION,
  next_at: 1_000,
};
// The largest time value a Date can hold (ECMAScript time value range).
const MAX_TIME_MS = 8.64e15;

function storedRun() {
  const stored = {
    run: {
      run_id: "run_a",
      room_id: "room_a",
      progression: "automatic",
      cancellation_pending: false,
      state: "running",
      revision: 1,
      updated_at: new Date(1_000).toISOString(),
      automation: { state: "ready", next_attempt_at: 1_000 },
      nodes: [{ state: "running" }],
    },
    continuation_session: SESSION,
  };
  return { body: JSON.stringify(stored), body_hash: hash(stored) };
}

function fakeSql(writes: unknown[][]): SqlLike {
  const row = storedRun();
  return {
    exec(query: string, ...args: unknown[]) {
      if (query.includes("sqlite_master")) return [{ 1: 1 }] as never;
      if (query.startsWith("SELECT body,body_hash FROM creator_records"))
        return [row] as never;
      if (query.startsWith("SELECT r.body,r.body_hash,c.due_at"))
        return [
          {
            ...row,
            due_at: 1_000,
            attempts: 0,
            schedule_run_id: "run_a",
            record_room: "room_a",
          },
        ] as never;
      if (query.startsWith("SELECT attempts FROM creator_run_continuations"))
        return [{ attempts: 0 }] as never;
      if (query.startsWith("UPDATE") || query.startsWith("DELETE"))
        writes.push([query, ...args]);
      return [] as never;
    },
  };
}

describe("creator continuation clock outside the Date range", () => {
  it("refuses a safe-integer now past the Date range with CREATOR_CONTINUATION_TIME, not a RangeError", () => {
    for (const now of [MAX_TIME_MS + 1, Number.MAX_SAFE_INTEGER]) {
      const writes: unknown[][] = [];
      let thrown: unknown;
      try {
        recordCreatorContinuationFailure(
          fakeSql(writes),
          SCOPE,
          CONTINUATION,
          { code: "TEMPORARY" },
          now,
        );
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DomainError);
      expect(thrown).toMatchObject({
        code: "CREATOR_CONTINUATION_TIME",
        status: 500,
      });
      expect(writes).toEqual([]);
      expect(() => creatorContinuations(fakeSql([]), SCOPE, now)).toThrow(
        expect.objectContaining({ code: "CREATOR_CONTINUATION_TIME", status: 500 }),
      );
    }
  });

  it("still records a failure at the last representable time", () => {
    const writes: unknown[][] = [];
    recordCreatorContinuationFailure(
      fakeSql(writes),
      SCOPE,
      CONTINUATION,
      { code: "TEMPORARY" },
      MAX_TIME_MS,
    );
    const record = writes.find(([query]) =>
      String(query).startsWith("UPDATE creator_records"),
    );
    expect(JSON.parse(String(record?.[1])).run.updated_at).toBe(
      "+275760-09-13T00:00:00.000Z",
    );
    expect(creatorContinuations(fakeSql([]), SCOPE, MAX_TIME_MS)).toHaveLength(1);
  });

  it("refuses zero now timestamps in both creatorContinuations and recordCreatorContinuationFailure", () => {
    const writes: unknown[][] = [];
    expect(() => creatorContinuations(fakeSql([]), SCOPE, 0)).toThrow(
      expect.objectContaining({ code: "CREATOR_CONTINUATION_TIME", status: 500 }),
    );
    expect(() =>
      recordCreatorContinuationFailure(
        fakeSql(writes),
        SCOPE,
        CONTINUATION,
        { code: "TEMPORARY" },
        0,
      ),
    ).toThrow(
      expect.objectContaining({ code: "CREATOR_CONTINUATION_TIME", status: 500 }),
    );
    expect(writes).toEqual([]);
  });
});
