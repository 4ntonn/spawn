import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const digest = `sha256:${"a".repeat(64)}`;
const workspace = (inputs: unknown[]) => ({
  templateId: "template-1",
  definitionVersion: 1,
  definitionHash: digest,
  method: "research",
  requestedCapabilities: [],
  capability: "research",
  requiredTools: "",
  output: "report",
  acceptance: "reviewed",
  exchanges: [],
  agentRoles: [
    {
      id: "role-1",
      name: "Researcher",
      instruction: "Research",
      kind: "agent",
      agentId: "agent-1",
      agentVersion: 1,
    },
  ],
  steps: [
    {
      id: "step-1",
      roleId: "role-1",
      action: "research",
      inputStepIds: [],
      taskIds: ["task-1"],
      attemptInputs: [{ taskId: "task-1", inputs }],
      accepted: null,
    },
  ],
});

describe("discovery attempt inputs", () => {
  it("refuses one attempt pinning an artifact twice", () => {
    const pin = { artifactId: "artifact-1", artifactRevision: 1, contentHash: digest };
    expect(discoveryWorkspace.safeParse(workspace([pin])).success).toBe(true);
    expect(
      discoveryWorkspace.safeParse(
        workspace([pin, { ...pin, artifactRevision: 2, contentHash: `sha256:${"b".repeat(64)}` }]),
      ).success,
    ).toBe(false);
  });
});
