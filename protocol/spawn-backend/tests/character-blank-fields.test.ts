import { describe, expect, it } from "vitest";
import {
  characterCapabilities,
  characterSharedBudget,
  characterWorkflow,
} from "../../src/api/characterMediaSchemas";

const workflow = {
  workflow_id: "wf_1",
  room_id: "room_1",
  revision: 1,
  kind: "image" as const,
  state: "running" as const,
  execution_mode: "live" as const,
  job_id: null,
  stopped: false,
  result_access_allowed: true,
  created_at: "2026-12-01T00:00:00.000Z",
  updated_at: "2026-12-01T00:00:00.000Z",
};
const budget = {
  budget_id: "budget_1",
  name: "Team budget",
  room_ids: ["room_1"],
  limit_micro_usd: "500000",
};
const capabilities = {
  version: "character-room-capabilities-v1" as const,
  available: true,
  reason: null,
  reference_transport: "private_inline_images" as const,
  live_avatar_available: false as const,
  recipes: [],
  references: [
    {
      artifact_id: "art_1",
      title: "Headshot",
      pin: {
        artifact_id: "art_1",
        owner_id: "owner_1",
        project_id: "proj_1",
        sha256: "a".repeat(64),
        mime_type: "image/png" as const,
      },
    },
  ],
};
const blanks = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("character blank-rendering fields", () => {
  it("accepts visible timestamps, budget name and reference title", () => {
    expect(characterWorkflow.safeParse(workflow).success).toBe(true);
    expect(characterSharedBudget.safeParse(budget).success).toBe(true);
    expect(characterCapabilities.safeParse(capabilities).success).toBe(true);
  });

  it("refuses blank-rendering values at their own paths", () => {
    for (const blank of blanks) {
      for (const field of ["created_at", "updated_at"] as const) {
        const parsed = characterWorkflow.safeParse({ ...workflow, [field]: blank });
        expect(parsed.success).toBe(false);
        if (!parsed.success)
          expect(parsed.error.issues.map((i) => i.path)).toContainEqual([field]);
      }
      const named = characterSharedBudget.safeParse({ ...budget, name: blank });
      expect(named.success).toBe(false);
      if (!named.success)
        expect(named.error.issues.map((i) => i.path)).toContainEqual(["name"]);
      const titled = characterCapabilities.safeParse({
        ...capabilities,
        references: [{ ...capabilities.references[0], title: blank }],
      });
      expect(titled.success).toBe(false);
      if (!titled.success)
        expect(titled.error.issues.map((i) => i.path)).toContainEqual([
          "references",
          0,
          "title",
        ]);
    }
  });
});
