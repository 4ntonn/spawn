import { describe, expect, it } from "vitest";
import { memory } from "../../src/api/schemas";

const base = {
  memory_id: "memory-1",
  agent_id: "agent-1",
  scope: "project",
  visibility: "private",
  text: "Remember this.",
  trust: "tool_observed",
  provenance: [{ kind: "tool_call", id: "prov-1" }],
};

describe("memory provenance kind visibility", () => {
  it("rejects a kind that renders as nothing", () => {
    for (const kind of ["", "  ", "\u200b", "\u2800", "\u0007", "\u0085"]) {
      const parsed = memory.safeParse({
        ...base,
        provenance: [{ kind, id: "prov-1" }],
      });
      expect(parsed.success, JSON.stringify(kind)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["provenance", 0, "kind"],
              message: "memory.provenance.kind must contain visible text",
            }),
          ]),
        );
      }
    }
  });

  it("accepts a visible kind", () => {
    expect(memory.safeParse(base).success).toBe(true);
    expect(
      memory.safeParse({
        ...base,
        provenance: [{ kind: "run", id: "prov-1", run_id: "run-1" }],
      }).success,
    ).toBe(true);
  });
});
