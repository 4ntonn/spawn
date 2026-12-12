import { describe, expect, it } from "vitest";
import { run } from "../../src/api/schemas";

const base = {
  run_id: "run-1",
  revision: 1,
  state: "running" as const,
  spent_micro_usd: "100",
  held_micro_usd: "50",
};

describe("run usage mirror", () => {
  it("accepts an exact mirror and a partial usage object", () => {
    expect(
      run.safeParse({
        ...base,
        usage: { spent_micro_usd: "100", held_micro_usd: "50" },
      }).success,
    ).toBe(true);
    expect(run.safeParse({ ...base, usage: {} }).success).toBe(true);
    // Numerically equal decimal spellings name the same amount.
    expect(
      run.safeParse({ ...base, usage: { spent_micro_usd: "100.0" } }).success,
    ).toBe(true);
  });

  it("rejects a usage object that disagrees with the top-level amounts", () => {
    const spent = run.safeParse({
      ...base,
      usage: { spent_micro_usd: "999" },
    });
    expect(spent.success).toBe(false);
    if (!spent.success) {
      expect(spent.error.issues[0]?.path).toEqual([
        "usage",
        "spent_micro_usd",
      ]);
    }
    const held = run.safeParse({
      ...base,
      usage: { held_micro_usd: "1" },
    });
    expect(held.success).toBe(false);
    if (!held.success) {
      expect(held.error.issues[0]?.path).toEqual(["usage", "held_micro_usd"]);
    }
  });
});
