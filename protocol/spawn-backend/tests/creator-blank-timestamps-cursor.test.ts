import { describe, expect, it } from "vitest";
import {
  creatorDraft,
  creatorRun,
  creatorRunPage,
} from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];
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
const baseDraft = {
  pipeline_id: "pipe_1",
  room_id: "room_1",
  revision: 1,
  definition_hash: digest,
  definition,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};
const baseRun = {
  run_id: "run_1",
  pipeline_id: "pipe_1",
  room_id: "room_1",
  revision: 1,
  review: {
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
          resolution: "720p",
          aspect_ratio: "16:9",
          generate_audio: false,
        },
        upper_bound_micro_usd: "1000",
        input_artifact_ids: [],
      },
    ],
  },
  shared_budget_id: null,
  state: "running" as const,
  nodes: [{ node_id: "gen_1", state: "waiting" as const }],
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
};

function expectBlankRefused(
  parsed: { success: boolean; error?: { issues: unknown[] } },
  path: (string | number)[],
  message: string,
) {
  expect(parsed.success).toBe(false);
  if (!parsed.success && parsed.error)
    expect(parsed.error.issues).toEqual(
      expect.arrayContaining([expect.objectContaining({ path, message })]),
    );
}

describe("blank-rendering creator timestamps and page cursor", () => {
  it("accepts visible timestamps, null archived_at/next_cursor, and a visible cursor", () => {
    expect(creatorDraft.safeParse(baseDraft).success).toBe(true);
    expect(creatorRun.safeParse(baseRun).success).toBe(true);
    expect(
      creatorRun.safeParse({ ...baseRun, archived_at: "2026-12-02T00:00:00Z" })
        .success,
    ).toBe(true);
    expect(
      creatorRunPage.safeParse({ runs: [baseRun], next_cursor: null }).success,
    ).toBe(true);
    expect(
      creatorRunPage.safeParse({ runs: [baseRun], next_cursor: "42:binding" })
        .success,
    ).toBe(true);
    expect(
      creatorRunPage.safeParse({ runs: [], next_cursor: "x".repeat(81) })
        .success,
    ).toBe(false);
  });

  it("refuses blank-rendering draft/run timestamps and cursor at their own paths", () => {
    for (const blank of blanks) {
      expectBlankRefused(
        creatorDraft.safeParse({ ...baseDraft, created_at: blank }),
        ["created_at"],
        "creatorDraft.created_at must contain visible text",
      );
      expectBlankRefused(
        creatorDraft.safeParse({ ...baseDraft, updated_at: blank }),
        ["updated_at"],
        "creatorDraft.updated_at must contain visible text",
      );
      expectBlankRefused(
        creatorRun.safeParse({ ...baseRun, created_at: blank }),
        ["created_at"],
        "creatorRun.created_at must contain visible text",
      );
      expectBlankRefused(
        creatorRun.safeParse({ ...baseRun, updated_at: blank }),
        ["updated_at"],
        "creatorRun.updated_at must contain visible text",
      );
      expectBlankRefused(
        creatorRun.safeParse({ ...baseRun, archived_at: blank }),
        ["archived_at"],
        "creatorRun.archived_at must contain visible text when present",
      );
      expectBlankRefused(
        creatorRunPage.safeParse({ runs: [], next_cursor: blank }),
        ["next_cursor"],
        "creatorRunPage.next_cursor must contain visible text when present",
      );
    }
  });
});
