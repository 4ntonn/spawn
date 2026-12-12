// Functional capacity invariants (issue #69). These run in `npm run check`
// and assert only admissions, refusals, dispositions, counts and worker
// service order. No timing value is asserted; the timed perf run is the
// separate opt-in `workbench/capacity-perf.mjs`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs fixture host module
import { A, B, C, openFixtureWorkbench } from "../../workbench/fixture-host.mjs";
// @ts-expect-error untyped .mjs harness module
import { jain, runCapacityHarness, summarize } from "../../workbench/capacity-harness.mjs";

type Scope = { project_ref: string; room_ref: string };
type Binding = { original_id: string };
type Journal = {
  enqueue(request: unknown, subject: unknown): Binding;
  claim(subject: unknown): { packet: { reference: Binding } } | null;
  cancel(id: string, subject: unknown): { status: string };
  status(id: string, subject: unknown): { state: string; attempts: number };
  counts(): { retained: number; unresolved: number; charged: number; capacity: number };
};

function withHost(capacity: number, fn: (host: any) => void) {
  const dir = mkdtempSync(join(tmpdir(), "capacity-invariants-"));
  const host = openFixtureWorkbench(dir, { capacity });
  try {
    fn(host);
  } finally {
    host.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
const journal = (host: any, scope: Scope): Journal => host.ws(scope).conversation;
const send = (host: any, source: Scope, target: Scope, key: string, thread = "limit") =>
  journal(host, source).enqueue(host.msg(source, target, key, thread), host.who(source).user);
const outboxRows = (host: any, scope: Scope) =>
  host.ws(scope).store.db.prepare("SELECT id,packet,state,attempts FROM offline_conversation_outbox_v1 ORDER BY id").all();

describe("capacity limiter invariants", () => {
  it("refuses over-admission without losing, changing or double-charging admitted originals", () => {
    withHost(3, (host) => {
      const admitted = [0, 1, 2].map((i) => send(host, A, B, "slot-" + i));
      const before = outboxRows(host, A);
      expect(journal(host, A).counts()).toMatchObject({ retained: 3, unresolved: 3, charged: 3, capacity: 3 });

      expect(() => send(host, A, B, "slot-3")).toThrow("OFFLINE_CAPACITY");
      expect(() => send(host, A, C, "slot-3-other-target")).toThrow("OFFLINE_CAPACITY");
      // An exact replay of an admitted original is answered from the
      // retained row even at the limit; it neither fails nor takes a slot.
      expect(send(host, A, B, "slot-1")).toEqual(admitted[1]);

      expect(outboxRows(host, A)).toEqual(before);
      expect(journal(host, A).counts()).toMatchObject({ retained: 3, charged: 3 });
      for (const binding of admitted) expect(journal(host, A).status(binding.original_id, host.who(A).user).state).toBe("queued");
    });
  });

  it("reuses exactly the slot that final evidence released, and nothing more", () => {
    withHost(2, (host) => {
      const admitted = [send(host, A, B, "reuse-0"), send(host, A, B, "reuse-1")];
      expect(() => send(host, A, B, "reuse-2")).toThrow("OFFLINE_CAPACITY");

      // One full worker round delivers exactly one original from A (round-robin).
      host.worker.tick(host.worker.lanes.length);
      expect(journal(host, A).counts()).toMatchObject({ unresolved: 1, retained: 2 });
      const states = admitted.map((b) => journal(host, A).status(b.original_id, host.who(A).user).state).sort();
      expect(states).toEqual(["applied", "queued"]);

      send(host, A, B, "reuse-2");
      expect(() => send(host, A, B, "reuse-3")).toThrow("OFFLINE_CAPACITY");
      expect(journal(host, A).counts()).toMatchObject({ retained: 3, unresolved: 2, charged: 2 });
    });
  });

  it("releases a slot for an unissued cancellation but keeps an issued cancellation charged until sealed", () => {
    withHost(2, (host) => {
      const a = journal(host, A), user = host.who(A).user;
      const queued = send(host, A, B, "cancel-queued");
      expect(a.cancel(queued.original_id, user).status).toBe("ORIGINAL_NO_EFFECT");
      expect(a.counts().charged).toBe(0);

      const issued = send(host, A, B, "cancel-issued");
      expect(a.claim(host.who(A).service)?.packet.reference.original_id).toBe(issued.original_id);
      expect(a.cancel(issued.original_id, user).status).toBe("UNKNOWN");
      send(host, A, B, "fills-last-slot");
      // The uncertain original still holds its slot: no reuse by assumption.
      expect(() => send(host, A, B, "must-wait")).toThrow("OFFLINE_CAPACITY");
      expect(a.counts().charged).toBe(2);

      const sealed = host.worker.reconcileConversation(A, issued.original_id, user, "seal_if_uncommitted", host.who(B).seal);
      expect(sealed.status).toBe("ORIGINAL_NO_EFFECT");
      expect(a.counts().charged).toBe(1);
      send(host, A, B, "must-wait");
      expect(a.counts().charged).toBe(2);
    });
  });

  it("never uses or frees another project's slot", () => {
    withHost(2, (host) => {
      send(host, A, C, "a-0");
      send(host, A, C, "a-1");
      expect(() => send(host, A, C, "a-2")).toThrow("OFFLINE_CAPACITY");
      // B's limit is independent of A being full.
      send(host, B, C, "b-0");
      send(host, B, C, "b-1");
      expect(() => send(host, B, C, "b-2")).toThrow("OFFLINE_CAPACITY");

      // Releasing one of A's slots by an unissued cancellation does not give B room.
      const a2 = journal(host, A);
      const id = outboxRows(host, A)[0].id as string;
      expect(a2.cancel(id, host.who(A).user).status).toBe("ORIGINAL_NO_EFFECT");
      expect(() => send(host, B, C, "b-2")).toThrow("OFFLINE_CAPACITY");
      send(host, A, C, "a-2");
      expect(journal(host, A).counts().charged).toBe(2);
      expect(journal(host, B).counts().charged).toBe(2);
    });
  });

  it("serves competing backlogged projects one original per worker round, without starvation", () => {
    withHost(8, (host) => {
      for (let i = 0; i < 6; i++) send(host, A, C, "fair-a-" + i, "fair-a-" + (i % 3));
      for (let i = 0; i < 2; i++) send(host, B, C, "fair-b-" + i, "fair-b");
      send(host, C, A, "fair-c-0", "fair-c");
      const pending = () => [A, B, C].map((s) => journal(host, s).counts().unresolved);
      const history = [pending()];
      while (pending().some((n) => n > 0)) {
        expect(history.length).toBeLessThan(10);
        host.worker.tick(host.worker.lanes.length);
        history.push(pending());
      }
      expect(history).toEqual([
        [6, 2, 1],
        [5, 1, 0],
        [4, 0, 0],
        [3, 0, 0],
        [2, 0, 0],
        [1, 0, 0],
        [0, 0, 0],
      ]);
    });
  });
});

describe("capacity harness", () => {
  it("summarizes percentiles only where the sample supports them", () => {
    expect(summarize([3, 1, 2])).toMatchObject({ n: 3, p50: 2, p95: null, p99: null, max: 3 });
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(summarize(hundred)).toMatchObject({ n: 100, p50: 50, p95: 95, p99: 99 });
    expect(summarize([]).p50).toBeNull();
    expect(jain([4, 4, 4])).toBe(1);
    expect(jain([3, 1])).toBeCloseTo(0.8);
  });

  // Two full harness runs on file-backed SQLite stores (synchronous=FULL):
  // about 1,150 fsync calls each, so the wall time follows disk latency.
  it("runs a small manifest with every functional check passing and a reproducible functional digest", { timeout: 60_000 }, () => {
    const manifest = { samples: 3, capacity: 4, histories: [0, 8], researchRows: [0, 70], competing: { a: 4, b: 2, c: 1 } };
    const first = runCapacityHarness(manifest);
    const second = runCapacityHarness(manifest);
    for (const [name, ok] of Object.entries(first.checks)) expect([name, ok]).toEqual([name, true]);
    expect(first.functional_sha256).toBe(second.functional_sha256);
    expect(first.workloads.retained_scan.research_local_capacity.map((r: any) => r.backfill_pages)).toEqual([1, 2]);
    expect(first.environment).toMatchObject({ node: process.version });
    expect(typeof first.environment.sqlite).toBe("string");
    // Portable report: no scratch directory or other absolute path leaks.
    const text = JSON.stringify(first);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toMatch(/spawn-capacity-harness-/);
  });

  it("rejects a manifest it cannot run honestly", () => {
    expect(() => runCapacityHarness({ samples: 0 })).toThrow("HARNESS_MANIFEST");
    expect(() => runCapacityHarness({ histories: [8, 0] })).toThrow("HARNESS_MANIFEST");
    expect(() => runCapacityHarness({ competing: { a: 2, b: 2, c: 1 } })).toThrow("HARNESS_MANIFEST");
    expect(() => runCapacityHarness({ capacity: 513 })).toThrow("HARNESS_MANIFEST");
  });
});
