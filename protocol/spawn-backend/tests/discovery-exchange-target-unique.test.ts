import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const digest = "sha256:" + "a".repeat(64);
const plan = (exchanges: { target: string; description: string }[]) => ({
  templateId: "template-1",
  definitionVersion: 1,
  definitionHash: digest,
  method: "review",
  requestedCapabilities: ["text.generate"],
  capability: "text.generate",
  requiredTools: "none",
  output: "findings",
  acceptance: "cited",
  exchanges,
  agentRoles: [
    {
      id: "role-1",
      name: "Reviewer",
      instruction: "Review",
      kind: "human",
      agentId: null,
      agentVersion: null,
    },
  ],
  steps: [
    {
      id: "step-1",
      roleId: "role-1",
      action: "Review",
      inputStepIds: [],
      taskIds: [],
      accepted: null,
    },
  ],
});

describe("discovery workspace exchanges", () => {
  it("refuses two exchanges to the same target", () => {
    expect(
      discoveryWorkspace.parse(
        plan([{ target: "room-a", description: "findings" }]),
      ).exchanges,
    ).toHaveLength(1);
    expect(() =>
      discoveryWorkspace.parse(
        plan([
          { target: "room-a", description: "findings" },
          { target: "room-a", description: "summary" },
        ]),
      ),
    ).toThrow();
  });
});
