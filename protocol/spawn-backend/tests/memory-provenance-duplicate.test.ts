import { describe, expect, it } from "vitest";
import { memory } from "../../src/api/schemas";

function makeMemory(provenance: unknown[]) {
  return {
    memory_id: "memory-1",
    agent_id: "agent-1",
    scope: "room",
    visibility: "private" as const,
    text: "Remember this",
    trust: "tool_observed" as const,
    provenance,
  };
}

describe("memory provenance entries", () => {
  it("accepts distinct provenance entries", () => {
    expect(
      memory.safeParse(
        makeMemory([
          { kind: "run", id: "source-1", run_id: "run-1" },
          { kind: "run", id: "source-1", run_id: "run-2" },
          { kind: "message", id: "source-1", run_id: "run-1" },
        ]),
      ).success,
    ).toBe(true);
  });

  it("rejects the same provenance entry written with invisible padding", () => {
    const parsed = memory.safeParse(
      makeMemory([
        { kind: "run", id: "source-1", run_id: "run-1" },
        { kind: "run ", id: " source-1\u200b", run_id: "run-1" },
      ]),
    );
    expect(parsed.success).toBe(false);
  });

  it("rejects the same provenance entry listed twice", () => {
    const entry = { kind: "run", id: "source-1", run_id: "run-1" };
    const parsed = memory.safeParse(makeMemory([entry, { ...entry }]));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["provenance"],
            message: "Duplicate provenance entry in memory.provenance",
          }),
        ]),
      );
    }
  });

  it("accepts provenance ids that differ only by an interior space", () => {
    expect(
      memory.safeParse(
        makeMemory([
          { kind: "run", id: "Source A", run_id: "run-1" },
          { kind: "run", id: "SourceA", run_id: "run-1" },
        ]),
      ).success,
    ).toBe(true);
  });

  it("accepts provenance ids that differ by an interior tab or ZWNJ", () => {
    expect(
      memory.safeParse(
        makeMemory([
          { kind: "run", id: "Source\tA", run_id: "run-1" },
          { kind: "run", id: "SourceA", run_id: "run-1" },
        ]),
      ).success,
    ).toBe(true);
    expect(
      memory.safeParse(
        makeMemory([
          { kind: "run", id: "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645", run_id: "run-1" },
          { kind: "run", id: "\u0645\u06cc\u062e\u0648\u0627\u0647\u0645", run_id: "run-1" },
        ]),
      ).success,
    ).toBe(true);
  });
});
