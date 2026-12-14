import { describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import {
  creatorContinuationNextAt,
  creatorContinuations,
  recordCreatorContinuationFailure,
} from "../src/core/creator-pipeline-continuation";
import type { SqlLike } from "../src/common";

const scope = { owner_id: "owner", project_id: "project" };
const session = {
  session_ref: "sess_1",
  session_epoch: 1,
  scope,
  expires_at_ms: 999_999_999,
};
const DUE = 1_000;
const NOW = 10_000;

function setup(run: Record<string, unknown>) {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T>(query: string, ...args: unknown[]): T[] {
      const statement = db.prepare(query);
      if (/^\s*(SELECT|PRAGMA)/i.test(query))
        return statement.all(...(args as SQLInputValue[])) as T[];
      statement.run(...(args as SQLInputValue[]));
      return [];
    },
  };
  const records = new CreatorPipelineRecords(sql, scope);
  records.put("run", "room_1", "run_1", {
    run: {
      run_id: "run_1",
      pipeline_id: "pipe_1",
      room_id: "room_1",
      revision: 1,
      state: "running",
      cancellation_pending: false,
      automation: { state: "ready", next_attempt_at: DUE },
      nodes: [{ node_id: "gen_1", state: "running" }],
      updated_at: new Date(DUE).toISOString(),
      ...run,
    },
    continuation_session: session,
  });
  return { db, sql };
}

describe("creator continuation manual progression", () => {
  it("removes the schedule row when a manual run's continuation fails, instead of redelivering it forever", () => {
    const { db, sql } = setup({ progression: "manual" });
    const due = creatorContinuations(sql, scope, NOW);
    expect(due).toHaveLength(1);
    recordCreatorContinuationFailure(sql, scope, due[0], { code: "TEMPORARY" }, NOW);
    expect(creatorContinuationNextAt(sql, scope)).toBeNull();
    expect(creatorContinuations(sql, scope, NOW)).toEqual([]);
    db.close();
  });
  it("still retries a manual run whose cancellation is pending", () => {
    const { db, sql } = setup({ progression: "manual", cancellation_pending: true });
    const due = creatorContinuations(sql, scope, NOW);
    expect(due).toHaveLength(1);
    recordCreatorContinuationFailure(sql, scope, due[0], { code: "TEMPORARY" }, NOW);
    expect(creatorContinuationNextAt(sql, scope)).toBe(NOW + 30_000);
    db.close();
  });
  it("still retries an automatic run", () => {
    const { db, sql } = setup({ progression: "automatic" });
    const due = creatorContinuations(sql, scope, NOW);
    expect(due).toHaveLength(1);
    recordCreatorContinuationFailure(sql, scope, due[0], { code: "TEMPORARY" }, NOW);
    expect(creatorContinuationNextAt(sql, scope)).toBe(NOW + 30_000);
    db.close();
  });
});
