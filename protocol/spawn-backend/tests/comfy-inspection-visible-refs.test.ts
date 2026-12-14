import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

const base = {
  inspection_version: "comfy-inspection-v1" as const,
  format: "comfy-api" as const,
  structurally_valid: true,
  execution_status: "not_admitted" as const,
  node_count: 1,
  link_count: 0,
  signature_snapshot: "sig-1",
  classes: [
    {
      class_type: "KSampler",
      node_count: 1,
      dependency_status: "unverified" as const,
      output_count: 1,
    },
  ],
  issues: [] as Array<Record<string, unknown>>,
  limitations: ["Offline inspection only."],
};
const blanks = ["", "   ", "\u200b", "\u2800", "\u0085", "\u{13430}"];

describe("comfyGraphInspection signature snapshot", () => {
  it("accepts a visible signature and issue references", () => {
    const parsed = comfyGraphInspection.safeParse({
      ...base,
      issues: [
        {
          severity: "warning",
          code: "missing-link",
          node_id: "3",
          input: "model",
          message: "Link 3 has no target.",
        },
      ],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects a blank-rendering signature_snapshot", () => {
    for (const blank of blanks) {
      const parsed = comfyGraphInspection.safeParse({
        ...base,
        signature_snapshot: blank,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success)
        expect(parsed.error.issues[0]?.path).toEqual(["signature_snapshot"]);
    }
  });
});
