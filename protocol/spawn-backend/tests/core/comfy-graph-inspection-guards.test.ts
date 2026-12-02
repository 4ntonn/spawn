import { describe, expect, it } from "vitest";
import {
  CONTENT_WORKFLOW_LIMITS,
  comfyGraphInspection,
} from "../../../src/api/contentWorkflowSchemas";
import { inspectComfyGraph } from "../../src/core/comfy-graph-inspection";

describe("inspectComfyGraph boundary guards", () => {
  it("reports INVALID_JSON instead of GRAPH_BYTES_LIMIT for non-string inputs", () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      const report = inspectComfyGraph(bad as unknown as string);
      expect(comfyGraphInspection.parse(report)).toEqual(report);
      expect(report.structurally_valid).toBe(false);
      expect(report.issues.map((item) => item.code)).toEqual(["INVALID_JSON"]);
    }
  });

  it("does not exceed graphLinks in report.link_count when LINK_LIMIT triggers", () => {
    const inputs: Record<string, [string, number]> = {};
    for (let i = 0; i <= CONTENT_WORKFLOW_LIMITS.graphLinks; i++) {
      inputs[`in_${i}`] = ["src", 0];
    }
    const raw = JSON.stringify({
      src: { class_type: "LoadImage", inputs: { image: "a.png" } },
      out: { class_type: "SaveImage", inputs },
    });
    const report = inspectComfyGraph(raw);
    expect(comfyGraphInspection.parse(report)).toEqual(report);
    expect(report.structurally_valid).toBe(false);
    expect(report.issues.some((item) => item.code === "LINK_LIMIT")).toBe(true);
    expect(report.link_count).toBe(CONTENT_WORKFLOW_LIMITS.graphLinks);
  });

  it("rejects blank or overlong override_display_id as INVALID_NODE_METADATA", () => {
    for (const badDisplayId of ["", "   ", "x".repeat(161)]) {
      const raw = JSON.stringify({
        a: {
          class_type: "SaveImage",
          inputs: {},
          override_display_id: badDisplayId,
        },
      });
      const report = inspectComfyGraph(raw);
      expect(comfyGraphInspection.parse(report)).toEqual(report);
      expect(report.structurally_valid).toBe(false);
      expect(
        report.issues.some((item) => item.code === "INVALID_NODE_METADATA"),
      ).toBe(true);
    }
  });

  it("does not emit spurious OUTPUT_NODE_MISSING when every node fails INVALID_NODE", () => {
    const report = inspectComfyGraph(JSON.stringify({ nodes: [], links: [] }));
    expect(comfyGraphInspection.parse(report)).toEqual(report);
    expect(report.structurally_valid).toBe(false);
    expect(report.issues.map((item) => item.code)).toEqual([
      "INVALID_NODE",
      "INVALID_NODE",
    ]);
  });
});
