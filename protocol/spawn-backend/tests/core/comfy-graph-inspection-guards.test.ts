import { describe, expect, it } from "vitest";
import {
  CONTENT_WORKFLOW_LIMITS,
  comfyGraphInspection,
} from "../../../src/api/contentWorkflowSchemas";
import { inspectComfyGraph } from "../../src/core/comfy-graph-inspection";

describe("inspectComfyGraph boundary guards", () => {
  it("emits compatibility-spelled classes as distinct registry keys that validate", () => {
    // The inspector groups by the exact class_type key, so KSampler and
    // its fullwidth spelling are two classes; the report validator must
    // accept the inspector's own output instead of folding them as one
    // display label.
    const report = inspectComfyGraph(
      JSON.stringify({
        a: { class_type: "KSampler", inputs: {} },
        b: { class_type: "\uFF2BSampler", inputs: {} },
        save: { class_type: "SaveImage", inputs: {} },
      }),
    );
    expect(report.classes.map((entry) => entry.class_type)).toEqual(
      expect.arrayContaining(["KSampler", "\uFF2BSampler", "SaveImage"]),
    );
    expect(report.classes).toHaveLength(3);
    expect(comfyGraphInspection.parse(report)).toEqual(report);
  });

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

  it("counts character limits in characters, not UTF-16 code units", () => {
    // "🎬" is one character but two UTF-16 code units. Each of these values
    // is within its stated character limit yet exceeds it in code units, so
    // the old `.length` checks rejected them.
    const emoji = "🎬";
    const displayId = emoji.repeat(100);
    const longString = emoji.repeat(10_000);
    const emojiKey = emoji.repeat(100);
    const raw = JSON.stringify({
      [emojiKey]: {
        class_type: "SaveImage",
        inputs: { text: longString },
        override_display_id: displayId,
      },
    });
    const report = inspectComfyGraph(raw);
    expect(comfyGraphInspection.parse(report)).toEqual(report);
    expect(report.issues.map((item) => item.code)).not.toContain(
      "STRING_LIMIT",
    );
    expect(report.issues.map((item) => item.code)).not.toContain("KEY_LIMIT");
    expect(report.issues.map((item) => item.code)).not.toContain(
      "INVALID_NODE_METADATA",
    );
    expect(report.structurally_valid).toBe(true);
  });

  it("counts linked node ids and class_type in characters, not UTF-16 code units", () => {
    // Follow-up to the character-limit fix: a 100-emoji node key is accepted
    // by parseGraphJson, so a direct link to it and a 100-emoji class_type
    // must be accepted too. 161 emoji are 161 characters, so both checks
    // must still reject them.
    const emoji = "🎬";
    const emojiKey = emoji.repeat(100);
    const linkReport = inspectComfyGraph(
      JSON.stringify({
        [emojiKey]: { class_type: "CheckpointLoaderSimple", inputs: {} },
        save: {
          class_type: "SaveImage",
          inputs: { images: [emojiKey, 0] },
        },
      }),
    );
    expect(comfyGraphInspection.parse(linkReport)).toEqual(linkReport);
    expect(linkReport.issues.map((item) => item.code)).not.toContain(
      "INVALID_LINK",
    );
    expect(linkReport.structurally_valid).toBe(true);

    const classReport = inspectComfyGraph(
      JSON.stringify({
        a: { class_type: emoji.repeat(100), inputs: {} },
        save: { class_type: "SaveImage", inputs: {} },
      }),
    );
    expect(comfyGraphInspection.parse(classReport)).toEqual(classReport);
    expect(classReport.issues.map((item) => item.code)).not.toContain(
      "INVALID_NODE",
    );
    expect(classReport.structurally_valid).toBe(true);

    const longLinkReport = inspectComfyGraph(
      JSON.stringify({
        a: {
          class_type: "SaveImage",
          inputs: { images: [emoji.repeat(161), 0] },
        },
      }),
    );
    expect(
      longLinkReport.issues.some((item) => item.code === "INVALID_LINK"),
    ).toBe(true);
    expect(longLinkReport.structurally_valid).toBe(false);

    const longClassReport = inspectComfyGraph(
      JSON.stringify({
        a: { class_type: emoji.repeat(161), inputs: {} },
        save: { class_type: "SaveImage", inputs: {} },
      }),
    );
    expect(
      longClassReport.issues.some((item) => item.code === "INVALID_NODE"),
    ).toBe(true);
    expect(longClassReport.structurally_valid).toBe(false);
  });

  it("still rejects character limits exceeded in characters", () => {
    // 161 emoji are 161 characters, so the 160-character display-id limit
    // must still reject them; 17,000 emoji exceed the 16,384-character
    // string limit. The fix must not turn the limits off.
    const emoji = "🎬";
    const displayReport = inspectComfyGraph(
      JSON.stringify({
        a: {
          class_type: "SaveImage",
          inputs: {},
          override_display_id: emoji.repeat(161),
        },
      }),
    );
    expect(
      displayReport.issues.some(
        (item) => item.code === "INVALID_NODE_METADATA",
      ),
    ).toBe(true);
    const stringReport = inspectComfyGraph(
      JSON.stringify({
        a: {
          class_type: "SaveImage",
          inputs: { text: emoji.repeat(17_000) },
        },
      }),
    );
    expect(
      stringReport.issues.some((item) => item.code === "STRING_LIMIT"),
    ).toBe(true);
    expect(stringReport.structurally_valid).toBe(false);
  });

  it("rejects blank-rendering-only node ids, class types, display ids, input names and link sources", () => {
    // trim() removes none of these, so a graph whose identifiers render
    // blank passed as structurally valid with a blank class in the report.
    for (const blank of ["\u200B", "\u2060\uFEFF", "\u2800", "\u115F\u1160", "\u3164", "\u0085", "\u0600", "\u{110bd}"]) {
      const cases: Array<[unknown, string]> = [
        [{ [blank]: { class_type: "SaveImage", inputs: {} } }, "INVALID_NODE"],
        [{ a: { class_type: blank, inputs: {} } }, "INVALID_NODE"],
        [
          { a: { class_type: "SaveImage", inputs: {}, override_display_id: blank } },
          "INVALID_NODE_METADATA",
        ],
        [
          { a: { class_type: "SaveImage", inputs: { [blank]: 1 } } },
          "INVALID_INPUT_NAME",
        ],
        [
          { a: { class_type: "SaveImage", inputs: { images: [blank, 0] } } },
          "INVALID_LINK",
        ],
      ];
      for (const [graph, code] of cases) {
        const report = inspectComfyGraph(JSON.stringify(graph));
        expect(comfyGraphInspection.parse(report)).toEqual(report);
        expect(report.structurally_valid).toBe(false);
        expect(report.issues.some((item) => item.code === code)).toBe(true);
      }
    }
    // Joiners inside visible text stay valid script shaping.
    const visible = inspectComfyGraph(
      JSON.stringify({
        a: { class_type: "SaveImage", inputs: { text: "گزارش پژوهش\u200Cگران" } },
      }),
    );
    expect(visible.structurally_valid).toBe(true);
  });
});
