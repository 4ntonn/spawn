import { describe, expect, it } from "vitest";
import { BullOriginalRecoverySource } from "../src/external-work/bull-original-recovery";

describe("bull original recovery page bound", () => {
  it("refuses a page size that cannot bound the scan before touching storage", () => {
    let queried = false;
    const sql = {
      exec() {
        queried = true;
        return [];
      },
    };
    const source = new BullOriginalRecoverySource(
      sql as never,
      { read: () => null },
      () => null,
    );
    for (const limit of [-1, 0, 1.5, Number.NaN, 257, Number.MAX_SAFE_INTEGER]) {
      expect(() => source.page(null, limit)).toThrow(RangeError);
      expect(() => source.page("order_a", limit)).toThrow(RangeError);
    }
    expect(queried).toBe(false);
    expect(source.page(null, 1)).toEqual([]);
    expect(source.page(null, 256)).toEqual([]);
    expect(queried).toBe(true);
  });
});
