import { describe, expect, it } from "vitest";
import { agent } from "../../src/api/schemas";

const baseAgent = {
  agent_id: "agent-1",
  project_id: "project-1",
  version: 1,
  status: "active",
  name: "Agent One",
  model_route_id: "route-1",
  system_instructions: "Be helpful.",
  backstory: "Spawned for tests.",
  visibility: "public",
};

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085"];

describe("blank-rendering agent identifiers", () => {
  it("rejects required identifiers that render as nothing", () => {
    for (const field of ["agent_id", "project_id", "model_route_id"] as const) {
      for (const value of blanks) {
        const parsed = agent.safeParse({ ...baseAgent, [field]: value });
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `agent.${field} must contain visible text`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("rejects present optional identifiers that render as nothing", () => {
    for (const field of ["owner_id", "verified_mint_address"] as const) {
      for (const value of blanks) {
        const parsed = agent.safeParse({ ...baseAgent, [field]: value });
        expect(parsed.success, `${field}=${JSON.stringify(value)}`).toBe(false);
        if (!parsed.success) {
          expect(parsed.error.issues).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: [field],
                message: `agent.${field} must contain visible text when present`,
              }),
            ]),
          );
        }
      }
    }
  });

  it("accepts real identifiers, omission, and a null mint address", () => {
    expect(
      agent.safeParse({
        ...baseAgent,
        owner_id: "owner-1",
        verified_mint_address: "Mint1111111111111111111111111111111111111",
      }).success,
    ).toBe(true);
    expect(agent.safeParse(baseAgent).success).toBe(true);
    expect(
      agent.safeParse({ ...baseAgent, verified_mint_address: null }).success,
    ).toBe(true);
    // Stored agents stay readable: a blank-rendering name saved before any
    // write-side rule must not hide the whole agent list.
    for (const name of ["  ", "\u200b", "\u2800"]) {
      expect(agent.safeParse({ ...baseAgent, name }).success).toBe(true);
    }
  });
});
