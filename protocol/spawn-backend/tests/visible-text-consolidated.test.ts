import { describe, expect, it } from "vitest";
import { hasVisibleLabel as apiHasVisibleLabel, hasVisibleText as apiHasVisibleText } from "../../src/api/visibleText";
import { hasVisibleLabel as backendHasVisibleLabel, hasVisibleText as backendHasVisibleText, remoteDomainError } from "../src/common";
import { agent, model } from "../../src/api/schemas";
import { characterCapabilities } from "../../src/api/characterMediaSchemas";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";
import { taskLink } from "../../src/api/roomSchemas";
import { validateAgent } from "../../src/features/agents/validation";
import { pixelGridProductionBrief } from "../src/external-work/pixel-grid-contract";

const BLANK_SAMPLES = [
  "",
  "   \n\t\u0085",
  "\u200b\u200c\u200d\ufeff",
  "\u2800\u115f\u1160\u3164\uffa0",
  "\ufffc",
  "\ufff9\ufffa\ufffb",
  "\u{13430}",
  "\ud800",
  "\ue003",
  "\ufdd0\uffff",
];

const LONE_MARKS = ["\u0301", "\u20d0", "\u0301\u20d0", "\u200b\u0301"];

describe("consolidated visible-text and label validation", () => {
  it("refuses blank-rendering fillers, lone surrogates, PUA-only, noncharacters, and lone marks", () => {
    for (const sample of BLANK_SAMPLES) {
      expect(apiHasVisibleText(sample), `apiHasVisibleText(${JSON.stringify(sample)})`).toBe(false);
      expect(backendHasVisibleText(sample), `backendHasVisibleText(${JSON.stringify(sample)})`).toBe(false);
      expect(apiHasVisibleLabel(sample), `apiHasVisibleLabel(${JSON.stringify(sample)})`).toBe(false);
      expect(backendHasVisibleLabel(sample), `backendHasVisibleLabel(${JSON.stringify(sample)})`).toBe(false);
    }
    for (const sample of LONE_MARKS) {
      expect(apiHasVisibleLabel(sample), `apiHasVisibleLabel(${JSON.stringify(sample)})`).toBe(false);
      expect(backendHasVisibleLabel(sample), `backendHasVisibleLabel(${JSON.stringify(sample)})`).toBe(false);
    }
  });

  it("retains attached combining marks, spacing marks, joiner-shaped text, and multilingual names", () => {
    for (const valid of ["e\u0301clair", "क\u093e", "A\u200dB", "The Backrooms"]) {
      expect(apiHasVisibleText(valid)).toBe(true);
      expect(apiHasVisibleLabel(valid)).toBe(true);
      expect(backendHasVisibleText(valid)).toBe(true);
      expect(backendHasVisibleLabel(valid)).toBe(true);
    }
  });

  it("applies shared visible-label validation across schemas and contracts", () => {
    const modelBase = {
      route_id: "route-1",
      provider: "openai",
      model: "gpt-5",
      purpose: "generation" as const,
      enabled: true,
      input_token_limit: 1000,
      output_token_limit: 1000,
      pricing_version: "v1",
      input_micro_usd_per_token: "1",
      output_micro_usd_per_token: "2",
    };
    expect(model.safeParse(modelBase).success).toBe(true);
    expect(model.safeParse({ ...modelBase, route_id: "\u0301" }).success).toBe(false);
    expect(model.safeParse({ ...modelBase, route_id: "\ue003" }).success).toBe(false);

    const agentBase = {
      agent_id: "agent-1",
      project_id: "project-1",
      version: 1,
      status: "active" as const,
      name: "Helper",
      model_route_id: "route-1",
      system_instructions: "Follow instructions.",
      backstory: "",
      visibility: "public" as const,
    };
    expect(agent.safeParse(agentBase).success).toBe(true);
    expect(agent.safeParse({ ...agentBase, agent_id: "\u0301" }).success).toBe(false);

    const linkBase = {
      task_id: "task-1",
      run_id: "run-1",
      role_id: "role-1",
      agent_id: "agent-1",
      agent_version: 1,
      workflow_id: null,
      state: "running" as const,
      artifact_ids: [],
      created_at: "2026-12-16T00:00:00Z",
    };
    expect(taskLink.safeParse(linkBase).success).toBe(true);
    expect(taskLink.safeParse({ ...linkBase, task_id: "\u0301" }).success).toBe(false);

    expect(
      characterCapabilities.safeParse({
        available: false,
        reason: "\u0301",
      }).success,
    ).toBe(false);

    expect(
      contentWorkflowCatalog.safeParse({
        version: "test",
        native_presets: ["\u0301"],
        providers: [],
      }).success,
    ).toBe(false);

    expect(
      Object.keys(
        validateAgent(
          {
            name: "\u0301",
            system_instructions: "\u2800\u0301",
            backstory: "",
            model_route_id: "route-1",
            visibility: "public",
          },
          [modelBase],
        ),
      ),
    ).toEqual(["name", "system_instructions"]);

    expect(() => pixelGridProductionBrief("\u2800\u0301", 65536)).toThrow("PIXEL_GRID_BRIEF_INVALID");

    const err = remoteDomainError(502, { code: "\u0301", message: "\ue003" }, "UPSTREAM_ERROR");
    expect(err.code).toBe("UPSTREAM_ERROR");
    expect(err.message).toBe("UPSTREAM_ERROR");
  });
});
