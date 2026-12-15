import { describe, expect, it } from "vitest";
import { comfyGraphInspection } from "../../../src/api/contentWorkflowSchemas";
import { inspectComfyGraph } from "../../src/core/comfy-graph-inspection";

describe("comfy inspection issue identifiers", () => {
  it("keeps the report valid when a node id or input name exceeds the issue field limit", () => {
    const longNode = "n".repeat(161);
    const longInput = "i".repeat(161);
    const report = inspectComfyGraph(
      JSON.stringify({
        [longNode]: { class_type: "", inputs: {} },
        save: {
          class_type: "SaveImage",
          inputs: { [longInput]: ["missing", 0], image: ["missing", 0] },
        },
      }),
    );
    expect(comfyGraphInspection.parse(report)).toEqual(report);
    expect(report.structurally_valid).toBe(false);
    for (const entry of report.issues) {
      expect(entry.node_id === undefined || entry.node_id.length <= 160).toBe(true);
      expect(entry.input === undefined || entry.input.length <= 160).toBe(true);
    }
    expect(report.issues.some((entry) => entry.code === "INVALID_NODE")).toBe(true);
    expect(report.issues.some((entry) => entry.code === "DANGLING_LINK")).toBe(true);
  });

  it("still names a node and input within the limit", () => {
    const report = inspectComfyGraph(
      JSON.stringify({
        save: { class_type: "SaveImage", inputs: { image: ["missing", 0] } },
      }),
    );
    expect(comfyGraphInspection.parse(report)).toEqual(report);
    expect(
      report.issues.some(
        (entry) =>
          entry.code === "DANGLING_LINK" &&
          entry.node_id === "save" &&
          entry.input === "image",
      ),
    ).toBe(true);
  });
});
