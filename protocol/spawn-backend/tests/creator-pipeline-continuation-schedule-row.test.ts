import { describe, expect, it } from "vitest";
import { hash, type SqlLike } from "../src/common";
import {
  creatorContinuationNextAt,
  creatorContinuations,
} from "../src/core/creator-pipeline-continuation";

const SCOPE = { owner_id: "owner_a", project_id: "proj_a" };
const SESSION = {
  session_ref: "sess_a",
  session_epoch: 1,
  scope: SCOPE,
  expires_at_ms: 999_999_999,
};

function storedRow(due_at: unknown, attempts: unknown) {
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
  return {
    body: JSON.stringify(stored),
    body_hash: hash(stored),
    due_at,
    attempts,
    schedule_run_id: "run_a",
    record_room: "room_a",
  };
}

function sqlWith(row: unknown): SqlLike {
  return {
    exec(query: string) {
      if (query.includes("sqlite_master")) return [{ 1: 1 }] as never;
      return [row] as never;
    },
  };
}

describe("creator continuation schedule row guards", () => {
  it("refuses a fractional, negative or non-numeric due_at or attempts as corrupt", () => {
    for (const [due, attempts] of [
      [1.5, 0],
      [-1, 0],
      ["soon", 0],
      [1_000, -1],
      [1_000, 1.5],
      [1_000, "many"],
    ] as const) {
      expect(() =>
        creatorContinuations(sqlWith(storedRow(due, attempts)), SCOPE, 2_000),
      ).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }),
      );
    }
    const ok = creatorContinuations(sqlWith(storedRow(1_000, 2)), SCOPE, 2_000);
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ run_id: "run_a", next_at: 1_000, attempts: 2 });
  });

  it("refuses a corrupt next-at value instead of returning it as a schedule time", () => {
    for (const due of [1.5, -1, "soon", Number.NaN]) {
      expect(() =>
        creatorContinuationNextAt(sqlWith({ due }), SCOPE),
      ).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }),
      );
    }
    expect(creatorContinuationNextAt(sqlWith({ due: null }), SCOPE)).toBeNull();
    expect(creatorContinuationNextAt(sqlWith({ due: 5_000 }), SCOPE)).toBe(5_000);
  });
});
