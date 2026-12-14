import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

function makeInspection(issue: Record<string, unknown>) {
  return {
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
    issues: [
      {
        severity: "warning" as const,
        code: "UNKNOWN_NODE_CLASS",
        message: "Class has no reference signature.",
        ...issue,
      },
    ],
    limitations: ["Offline inspection only."],
  };
}

describe("comfyGraphInspection issue input", () => {
  it("refuses a present input that renders as nothing", () => {
    // The inspector omits `input` for an invalid input name and only
    // attaches it after the name passes its visible-text check, so a
    // present-but-blank input names no input the reader can find.
    for (const input of [
      "",
      "   ",
      "\u2800",
      "\u200b",
      "\u0085",
      "\u0007",
      "\u115f\u1160",
    ]) {
      const parsed = comfyGraphInspection.safeParse(
        makeInspection({ node_id: "1", input }),
      );
      expect(parsed.success, JSON.stringify(input)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["issues", 0, "input"] }),
          ]),
        );
      }
    }
  });

  it("keeps omitted, visible and padded input names unchanged", () => {
    expect(comfyGraphInspection.safeParse(makeInspection({})).success).toBe(
      true,
    );
    for (const input of ["seed", " seed ", "\u11ff"]) {
      const parsed = comfyGraphInspection.safeParse(
        makeInspection({ node_id: "1", input }),
      );
      expect(parsed.success, JSON.stringify(input)).toBe(true);
      if (parsed.success) {
        expect(parsed.data.issues[0]?.input).toBe(input);
      }
    }
  });

  it("still carries a blank node_id naming the offending node", () => {
    // Unlike `input`, the inspector emits the raw node_id on its
    // INVALID_NODE issue precisely when that id renders as nothing.
    expect(
      comfyGraphInspection.safeParse(makeInspection({ node_id: "\u2800" }))
        .success,
    ).toBe(true);
  });
});
