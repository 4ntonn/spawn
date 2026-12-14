import { describe, expect, it } from "vitest";
import { discoveryWorkspace } from "../../src/api/discoveryWorkspace";

const HASH = `sha256:${"a".repeat(64)}`;
function plan(requestedCapabilities: string[]) {
  return {
    templateId: "template-1",
    definitionVersion: 1 as const,
    definitionHash: HASH,
    method: "method-1",
    requestedCapabilities,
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
        accepted: null,
      },
    ],
  };
}

describe("discoveryWorkspace requested capabilities", () => {
  it("accepts distinct requested capabilities", () => {
    expect(
      discoveryWorkspace.safeParse(plan(["art.pixel_grid", "research"])).success,
    ).toBe(true);
  });

  it("refuses the same requested capability twice", () => {
    expect(
      discoveryWorkspace.safeParse(plan(["art.pixel_grid", "art.pixel_grid"]))
        .success,
    ).toBe(false);
  });
});
