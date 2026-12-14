import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const HASH = `sha256:${"a".repeat(64)}`;
const valid = {
  templateId: "template-1",
  definitionVersion: 1 as const,
  definitionHash: HASH,
  method: "method-1",
  requestedCapabilities: [],
  capability: "capability-1",
  requiredTools: "none",
  output: "output-1",
  acceptance: "acceptance-1",
  exchanges: [],
  agentRoles: [
    {
      id: "role-1",
      name: "Resident",
      instruction: "Do the work",
      kind: "human" as const,
      agentId: null,
      agentVersion: null,
    },
  ],
  steps: [
    {
      id: "step-1",
      roleId: "role-1",
      action: "First",
      inputStepIds: [],
      taskIds: [],
      accepted: {
        artifactId: "artifact-1",
        artifactRevision: 1,
        contentHash: HASH,
        title: "First output",
        acceptedAt: "2026-12-14T00:00:00Z",
      },
    },
    {
      id: "step-2",
      roleId: "role-1",
      action: "Second",
      inputStepIds: ["step-1"],
      taskIds: ["task-1"],
      attemptInputs: [
        {
          taskId: "task-1",
          inputs: [
            { artifactId: "artifact-1", artifactRevision: 1, contentHash: HASH },
          ],
        },
      ],
      accepted: null,
    },
  ],
};
const clone = () => structuredClone(valid);

describe("discoveryWorkspace duplicate references", () => {
  it("accepts distinct step, task, artifact and resident references", () => {
    expect(discoveryWorkspace.safeParse(valid).success).toBe(true);
  });

  it("refuses a step listing the same input step or task twice", () => {
    const dupInput = clone();
    dupInput.steps[1].inputStepIds = ["step-1", "step-1"];
    expect(discoveryWorkspace.safeParse(dupInput).success).toBe(false);
    const dupTask = clone();
    dupTask.steps[1].taskIds = ["task-1", "task-1"];
    expect(discoveryWorkspace.safeParse(dupTask).success).toBe(false);
  });

  it("refuses an attempt listing the same input artifact twice", () => {
    const dup = clone();
    dup.steps[1].attemptInputs[0].inputs.push({
      artifactId: "artifact-1",
      artifactRevision: 1,
      contentHash: HASH,
    });
    expect(discoveryWorkspace.safeParse(dup).success).toBe(false);
  });

  it("refuses two resident roles bound to the same agent", () => {
    const dup = clone();
    dup.agentRoles = [
      {
        id: "role-1",
        name: "First resident",
        instruction: "Do the work",
        kind: "agent" as const,
        agentId: "agent-1",
        agentVersion: 1,
      },
      {
        id: "role-2",
        name: "Second resident",
        instruction: "Review the work",
        kind: "agent" as const,
        agentId: "agent-1",
        agentVersion: 1,
      },
    ];
    expect(discoveryWorkspace.safeParse(dup).success).toBe(false);
  });
});
