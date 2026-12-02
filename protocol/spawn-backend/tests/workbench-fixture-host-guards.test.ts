import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs fixture host module
import { A, B, openFixtureWorkbench } from "../../workbench/fixture-host.mjs";

function withTempDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "fixture-host-guards-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("openFixtureWorkbench clock, options, and authority fail-closed guards", () => {
  it("rejects non-decimal fixture-time metadata and closed-host clock reads with FIXTURE_CLOCK", () => {
    withTempDir((dir) => {
      const host = openFixtureWorkbench(dir);
      host.close();

      expect(() => host.now()).toThrow("FIXTURE_CLOCK");
      expect(() => host.advance(10)).toThrow("FIXTURE_CLOCK");

      host.reopen();
      const controlStore = host.worker.control;
      for (const badTime of ["0x3e8", "1e3", " 1000 ", "1000.0"]) {
        controlStore.atomic(() => controlStore.setMeta("fixture-time", badTime));
        expect(() => host.now()).toThrow("FIXTURE_CLOCK");
      }
      host.close();
    });
  });

  it("denies malformed authority inputs and corrupt seal outbox JSON cleanly instead of throwing", () => {
    withTempDir((dir) => {
      const host = openFixtureWorkbench(dir);
      try {
        const aConv = host.ws(A).conversation;
        const bConv = host.ws(B).conversation;
        const aRes = host.ws(A).research;

        // Malformed inputs to authority callbacks must return false, not throw TypeError.
        expect(aConv.authorize("enqueue", host.who(A).user, null)).toBe(false);
        expect(aConv.authorize("enqueue", host.who(A).user, {})).toBe(false);
        expect(aRes.authority("append", host.who(A).user, null)).toBe(false);
        expect(aRes.authority("append", host.who(A).user, { envelope: null })).toBe(false);
        expect(aRes.authorizeObservation("request", host.who(A).service, null)).toBe(false);

        // Corrupt retained outbox packet JSON must cause recipient seal_if_uncommitted to fail closed as INACCESSIBLE.
        const req = host.msg(A, B, "seal-corrupt", "chat");
        const original = aConv.enqueue(req, host.who(A).user);
        const lease = aConv.claim(host.who(A).service);
        aConv.cancel(original.original_id, host.who(A).user);
        aConv.prepareRecovery(original.original_id, host.who(A).user, "seal_if_uncommitted");
        host.ws(A).store.db
          .prepare("UPDATE offline_conversation_outbox_v1 SET packet = ? WHERE id = ?")
          .run("{corrupt-json", original.original_id);

        const observed = bConv.observe(lease.packet.reference, host.who(B).seal, "seal_if_uncommitted");
        expect(observed.status).toBe("INACCESSIBLE");
      } finally {
        host.close();
      }
    });
  });

  it("rejects non-object options with FIXTURE_OPTIONS instead of a raw TypeError", () => {
    withTempDir((dir) => {
      expect(() => openFixtureWorkbench(dir, null)).toThrow("FIXTURE_OPTIONS");
      expect(() => openFixtureWorkbench(dir, [])).toThrow("FIXTURE_OPTIONS");
      expect(() => openFixtureWorkbench(dir, "bad")).toThrow("FIXTURE_OPTIONS");
    });
  });
});
