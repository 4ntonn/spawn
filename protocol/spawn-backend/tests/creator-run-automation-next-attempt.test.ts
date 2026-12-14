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
  state: "running" as const,
  nodes: [{ node_id: "gen_1", state: "waiting" as const }],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};
const NEXT = 1_700_000_000_000;
// The continuation writer only ever pairs a next attempt with "ready":
// blocked_authority, blocked_review and outcome_unknown are written with
// next_attempt_at null and their schedule row deleted, and "finished" is
// the settled default with no next attempt.
const unschedulable = [
  "blocked_authority",
  "blocked_review",
  "outcome_unknown",
  "finished",
] as const;

describe("creatorRun automation next_attempt_at", () => {
  it("keeps a retained run readable and pageable", () => {
    for (const state of unschedulable) {
      const retained = {
        ...run,
        automation: { state, next_attempt_at: NEXT },
      };
      expect(creatorRun.safeParse(retained).success).toBe(true);
      expect(
        creatorRunPage.safeParse({ runs: [retained], next_cursor: null })
          .success,
      ).toBe(true);
    }
  });

  it("rejects an unschedulable automation state carrying a next attempt at write admission", () => {
    for (const state of unschedulable) {
      const parsed = creatorRunWrite.safeParse({
        ...run,
        automation: { state, next_attempt_at: NEXT },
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

  it("accepts ready with a next attempt and unschedulable states without one", () => {
    expect(
      creatorRunWrite.safeParse({
        ...run,
        automation: { state: "ready", next_attempt_at: NEXT },
      }).success,
    ).toBe(true);
    for (const state of unschedulable) {
      expect(
        creatorRunWrite.safeParse({
          ...run,
          automation: { state, next_attempt_at: null },
        }).success,
      ).toBe(true);
    }
  });

  it("refuses fresh scheduling of an unschedulable automation state in the record store", () => {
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
    const stored = (state: string) => ({
      run: {
        run_id: "run_1",
        pipeline_id: "pipe_1",
        room_id: "room_1",
        revision: 1,
        state: "running",
        cancellation_pending: false,
        automation: { state, next_attempt_at: NEXT },
      },
    });
    for (const state of unschedulable) {
      expect(() =>
        records.put("run", "room_1", "run_1", stored(state)),
      ).toThrow("CREATOR_RECORD_INVALID");
    }
    expect(creatorContinuationNextAt(sql, scope)).toBeNull();
    // A ready automation still schedules.
    records.put("run", "room_1", "run_1", stored("ready"));
    expect(creatorContinuationNextAt(sql, scope)).toBe(NEXT);
    db.close();
  });
});
