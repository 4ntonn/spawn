import { describe, expect, it, vi } from "vitest";
import { BullRecoveryRuntime } from "../src/external-work/bull-recovery-runtime";

describe("BullRecoveryRuntime.hint own-property validation", () => {
  it("ignores hints whose event/chain/agreementId are inherited from the prototype", async () => {
    const sql = { exec: vi.fn(() => [{ next_sweep_at: 10_000 }]) } as any;
    const queue = { wake: vi.fn(() => "woke"), nextWakeAt: vi.fn(() => 10_000) } as any;
    const source = {
      lookupAgreement: vi.fn(() => ({
        disposition: "eligible",
        orderId: "ord-1",
        roomId: "room-1",
      })),
    } as any;
    const runtime = new BullRecoveryRuntime(sql, queue, source, {
      sweepIntervalMs: 60_000,
      pageIntervalMs: 5_000,
      errorRetryMs: 1_000,
      maxPage: 10,
    });
    const arm = vi.fn(async () => {});

    const inherited = Object.assign(
      Object.create({
        event: "agreement.ready",
        chain: "base",
        agreementId: "42",
      }),
      { a: 1, b: 2, c: 3 },
    );

    expect(await runtime.hint(inherited, 1_000, arm)).toBe("ignored");
    expect(source.lookupAgreement).not.toHaveBeenCalled();
    expect(queue.wake).not.toHaveBeenCalled();

    const valid = {
      event: "agreement.ready",
      chain: "base",
      agreementId: "42",
    };
    expect(await runtime.hint(valid, 1_000, arm)).toBe("woke");
    expect(source.lookupAgreement).toHaveBeenCalledWith("base", "42");
  });
});
