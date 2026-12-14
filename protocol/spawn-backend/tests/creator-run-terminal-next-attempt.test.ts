import { describe, expect, it } from "vitest";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import {
  creatorRun,
  creatorRunPage,
  creatorRunWrite,
} from "../../src/api/creatorPipelineSchemas";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";
import { creatorContinuationNextAt } from "../src/core/creator-pipeline-continuation";
import type { SqlLike } from "../src/common";

const digest = `sha256:${"a".repeat(64)}`;
const definition = {
  version: 1 as const,
  name: "Creator flow",
  preset_id: null,
  sources: [],
  nodes: [
    {
      node_id: "gen_1",
      kind: "generate_video" as const,
      prompt: "A scenic sunrise",
      recipe_id: null,
      role_id: null,
      reference_artifact_id: null,
    },
  ],
};
const review = {
  review_id: "rev_1",
  review_hash: digest,
  pipeline_id: "pipe_1",
  room_id: "room_1",
  draft_revision: 1,
  definition_hash: digest,
  room_revision: 1,
  capability_hash: digest,
  authority_hash: digest,
  expires_at: 1_700_000_000_000,
  definition,
  total_micro_usd: "1000",
  generations: [
    {
      node_id: "gen_1",
      role_id: "role_1",
      request: {
        kind: "video" as const,
        prompt: "A scenic sunrise",
        model: "vendor/video-model",
        duration: 5,
        resolution: "720p" as const,
        aspect_ratio: "16:9" as const,
        generate_audio: false,
      },
      upper_bound_micro_usd: "1000",
      input_artifact_ids: [],
    },
  ],
};
const run = {
  run_id: "run_1",
  pipeline_id: "pipe_1",
  room_id: "room_1",
  revision: 1,
  review,
  shared_budget_id: null,
  nodes: [{ node_id: "gen_1", state: "waiting" as const }],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};
const scheduled = { state: "ready" as const, next_attempt_at: 1_700_000_000_000 };

describe("creatorRun terminal next_attempt_at", () => {
  it("keeps a retained settled run readable and pageable", () => {
    // Legacy terminal bodies already carrying a timestamp are retained
    // state (see #1182's regression): the shared read schema and the
    // paged reader must not start refusing them.
    for (const state of ["completed", "failed", "cancelled"] as const) {
      const retained = { ...run, state, automation: scheduled };
      expect(creatorRun.safeParse(retained).success).toBe(true);
      expect(
        creatorRunPage.safeParse({ runs: [retained], next_cursor: null })
          .success,
      ).toBe(true);
    }
  });

  it("rejects a settled run that still schedules a next attempt at write admission", () => {
    for (const state of ["completed", "failed", "cancelled"] as const) {
      const parsed = creatorRunWrite.safeParse({
        ...run,
        state,
        automation: scheduled,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["automation", "next_attempt_at"],
            }),
          ]),
        );
      }
    }
  });

  it("accepts a running run with a next attempt and a settled run without one", () => {
    expect(
      creatorRunWrite.safeParse({
        ...run,
        state: "running",
        automation: scheduled,
      }).success,
    ).toBe(true);
    expect(
      creatorRunWrite.safeParse({
        ...run,
        state: "completed",
        automation: { state: "finished", next_attempt_at: null },
      }).success,
    ).toBe(true);
  });

  it("keeps the pending-cancellation retry schedulable", () => {
    expect(
      creatorRunWrite.safeParse({
        ...run,
        state: "cancelled",
        cancellation_pending: true,
        automation: scheduled,
      }).success,
    ).toBe(true);
  });

  it("refuses fresh scheduling of a settled run in the record store", () => {
    const db = new DatabaseSync(":memory:");
    const sql: SqlLike = {
      exec<T>(query: string, ...args: unknown[]): T[] {
        const statement = db.prepare(query);
        if (/^\s*(SELECT|PRAGMA)/i.test(query))
          return statement.all(...args as SQLInputValue[]) as T[];
        statement.run(...args as SQLInputValue[]);
        return [];
      },
    };
    const scope = { owner_id: "owner", project_id: "project" };
    const records = new CreatorPipelineRecords(sql, scope);
    const stored = (state: string, cancellation_pending = false) => ({
      run: {
        run_id: "run_1",
        pipeline_id: "pipe_1",
        room_id: "room_1",
        revision: 1,
        state,
        cancellation_pending,
        automation: scheduled,
      },
    });
    for (const state of ["completed", "failed", "cancelled"]) {
      expect(() =>
        records.put("run", "room_1", "run_1", stored(state)),
      ).toThrow("CREATOR_RECORD_INVALID");
    }
    expect(creatorContinuationNextAt(sql, scope)).toBeNull();
    // Running and pending-cancellation writes still schedule.
    records.put("run", "room_1", "run_1", stored("running"));
    expect(creatorContinuationNextAt(sql, scope)).toBe(
      scheduled.next_attempt_at,
    );
    records.put("run", "room_1", "run_1", stored("cancelled", true));
    expect(creatorContinuationNextAt(sql, scope)).toBe(
      scheduled.next_attempt_at,
    );
    db.close();
  });
});
