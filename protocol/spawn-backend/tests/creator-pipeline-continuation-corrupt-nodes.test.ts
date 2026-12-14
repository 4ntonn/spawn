import { describe, expect, it } from "vitest";
import { hash, type SqlLike } from "../src/common";
import {
  recordCreatorContinuationFailure,
  type CreatorContinuation,
} from "../src/core/creator-pipeline-continuation";

const scope = { owner_id: "owner_a", project_id: "proj_a" };
const session = {
  session_ref: "sess_a",
  session_epoch: 1,
  scope,
  expires_at_ms: 999_999_999,
} as CreatorContinuation["session"];
const original: CreatorContinuation = {
  run_id: "run_a",
  room_id: "room_a",
  session,
  next_at: 1_000,
};

function storedWith(run: Record<string, unknown>) {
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
      ...run,
    },
    continuation_session: session,
  };
  return { body: JSON.stringify(stored), body_hash: hash(stored) };
}

function sqlFor(row: { body: string; body_hash: string }, queries: string[] = []): SqlLike {
  return {
    exec(query: string) {
      queries.push(query);
      if (query.startsWith("SELECT body,body_hash FROM creator_records"))
        return [row] as never;
      if (query.startsWith("SELECT attempts FROM creator_run_continuations"))
        return [{ attempts: 0 }] as never;
      return [] as never;
    },
  };
}

describe("creator-pipeline-continuation corrupt stored run shape", () => {
  it("fails closed with CREATOR_RECORD_CORRUPT on a hash-matching run with corrupt nodes or revision", () => {
    for (const run of [
      { nodes: [null] },
      { nodes: [{ state: 1 }] },
      { revision: 1.5 },
      { revision: 0 },
      { revision: Number.MAX_SAFE_INTEGER },
    ]) {
      expect(() =>
        recordCreatorContinuationFailure(
          sqlFor(storedWith(run)),
          scope,
          original,
          { code: "TEMPORARY" },
          10_000,
        ),
      ).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }),
      );
    }
  });

  it("still reschedules a well-formed running run", () => {
    const queries: string[] = [];
    recordCreatorContinuationFailure(
      sqlFor(storedWith({}), queries),
      scope,
      original,
      { code: "TEMPORARY" },
      10_000,
    );
    expect(
      queries.some((query) =>
        query.startsWith("INSERT INTO creator_run_continuations"),
      ),
    ).toBe(true);
  });
});
