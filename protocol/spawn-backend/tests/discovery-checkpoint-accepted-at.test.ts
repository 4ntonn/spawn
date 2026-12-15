import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const digest = `sha256:${"a".repeat(64)}`;

function workspace(acceptedAt: string) {
  return {
    templateId: "template-1",
    definitionVersion: 1 as const,
    definitionHash: digest,
    method: "survey",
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
        instruction: "Research the topic",
        kind: "human" as const,
        agentId: null,
        agentVersion: null,
      },
    ],
    steps: [
      {
        id: "step-1",
        roleId: "role-1",
        action: "Gather evidence",
        inputStepIds: [],
        taskIds: [],
        accepted: {
          artifactId: "artifact-1",
          artifactRevision: 1,
          contentHash: digest,
          title: "Evidence",
          acceptedAt,
        },
      },
    ],
  };
}

describe("discovery checkpoint acceptedAt", () => {
  it("must be a real ISO timestamp, not any nonempty string", () => {
    for (const bad of ["not-a-date", "2026-13-01T00:00:00Z", "2026-02-30T00:00:00Z", "  "]) {
      expect(discoveryWorkspace.safeParse(workspace(bad)).success, bad).toBe(false);
    }
    expect(
      discoveryWorkspace.safeParse(workspace("2026-12-15T02:00:00.000Z")).success,
    ).toBe(true);
    expect(
      discoveryWorkspace.safeParse(workspace("2026-12-15T09:00:00+07:00")).success,
    ).toBe(true);
  });
});
