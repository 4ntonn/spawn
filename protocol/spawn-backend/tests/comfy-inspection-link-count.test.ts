import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../src/api/contentWorkflowSchemas";

const invalidReport = {
  inspection_version: "comfy-inspection-v1" as const,
  format: "comfy-api" as const,
  structurally_valid: false,
  execution_status: "not_admitted" as const,
  node_count: 0,
  link_count: 0,
  signature_snapshot: "snapshot",
  classes: [],
  issues: [
    {
      severity: "error" as const,
      code: "EMPTY_GRAPH",
      message: "The API graph must contain at least one node.",
    },
  ],
  limitations: ["Offline inspection only."],
};

describe("comfyGraphInspection link_count requires a valid node", () => {
  it("accepts an invalid report with no nodes and no links", () => {
    expect(comfyGraphInspection.safeParse(invalidReport).success).toBe(true);
  });

  it("rejects links on a report with no nodes at all", () => {
    const parsed = comfyGraphInspection.safeParse({
      ...invalidReport,
      link_count: 1,
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["link_count"] }),
        ]),
      );
    }
  });

  it("rejects links when every counted node was invalid", () => {
    const parsed = comfyGraphInspection.safeParse({
      ...invalidReport,
      node_count: 3,
      link_count: 2,
      issues: [
        {
          severity: "error" as const,
          code: "INVALID_NODE",
          message: "Each API node needs a nonempty class_type.",
        },
      ],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["link_count"] }),
        ]),
      );
    }
  });

  it("accepts links alongside a valid node on an invalid report", () => {
    expect(
      comfyGraphInspection.safeParse({
        ...invalidReport,
        node_count: 3,
        link_count: 2,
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
            severity: "error" as const,
            code: "INVALID_NODE",
            message: "Each API node needs a nonempty class_type.",
          },
        ],
      }).success,
    ).toBe(true);
  });
});
