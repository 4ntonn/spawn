// Admission and claim cost of the offline conversation journal (issue #69).
// Admission counts unresolved originals and the worker selects the next one;
// neither may read the retained packet rows to do so. The one read that still
// covers every retained original is the `retained` count, which SQLite takes
// from the primary-key index without opening a row. These tests assert the
// counts, the service order and the query plans. No timing value is asserted;
// `workbench/capacity-perf.mjs` reports the timings.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { CONVERSATION_VERSION, ConversationJournal } from "../src/core/offline-conversation.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
// @ts-expect-error untyped .mjs fixture host module
import { A, B, openFixtureWorkbench } from "../../workbench/fixture-host.mjs";

const OUTBOX = "offline_conversation_outbox_v1";
const INDEX = "offline_conversation_unresolved_v1";
const THREAD_INDEX = "offline_conversation_unresolved_thread_v1";
const UNRESOLVED_INDEX = /USING (COVERING )?INDEX offline_conversation_unresolved_(thread_)?v1\b/;
type Row = { state: string; attempts: number };
type Counts = { retained: number; unresolved: number; uncertain: number; charged: number };

function withDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "admission-count-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
function withHost(capacity: number, fn: (host: any, dir: string) => void) {
  withDir((dir) => {
    const host = openFixtureWorkbench(dir, { capacity });
    try {
      fn(host, dir);
    } finally {
      host.close();
    }
  });
}
const rows = (db: DatabaseSync) => db.prepare(`SELECT state,attempts FROM ${OUTBOX}`).all() as Row[];
/** The definition of the three counts, recomputed from every retained row. */
function recount(db: DatabaseSync): Counts {
  const all = rows(db);
  const unresolved = all.filter((r) => r.state !== "applied" && r.state !== "no_effect").length;
  const uncertain = all.filter((r) => r.state === "unknown" || (r.attempts > 0 && r.state === "leased")).length;
  return { retained: all.length, unresolved, uncertain, charged: unresolved };
}
/** The statements `fn` runs through the journal and its store. */
function statements(journal: any, fn: () => void): string[] {
  const real = journal.sql;
  const seen: string[] = [];
  const recorder = { exec: (q: string, ...p: unknown[]) => { seen.push(q); return real.exec(q, ...p); } };
  journal.sql = recorder;
  journal.store.sql = recorder;
  try {
    fn();
  } finally {
    journal.sql = real;
    journal.store.sql = real;
  }
  return seen;
}
const plan = (db: DatabaseSync, q: string) => (db.prepare("EXPLAIN QUERY PLAN " + q).all() as { detail: string }[]).map((r) => r.detail);
/** The statements one `counts()` call runs, with SQLite's plan for each. */
const countPlans = (journal: any, db: DatabaseSync) => statements(journal, () => journal.counts()).map((q) => plan(db, q));
const PRIMARY_KEY = `sqlite_autoindex_${OUTBOX}_1`;
const UNRESOLVED_SCAN = `SCAN ${OUTBOX} USING COVERING INDEX ${INDEX}`;
/** The only read of every retained original: a bare count over the primary-key index. */
const RETAINED_COUNT = `SCAN ${OUTBOX} USING COVERING INDEX ${PRIMARY_KEY}`;
function expectIndexOnly(plans: string[][]) {
  // One statement, so retained, unresolved and uncertain share one snapshot.
  expect(plans).toHaveLength(1);
  // The exact plan: unresolved originals from the partial index, and one
  // scalar subquery that counts the primary-key index. Nothing else, so no
  // row-by-row subquery and no read of the table or of the (thread,id) index.
  expect(plans[0]).toEqual([UNRESOLVED_SCAN, expect.stringMatching(/^SCALAR SUBQUERY \d+$/), RETAINED_COUNT]);
}
/** Every plan step of the statements `fn` runs against the outbox. */
function outboxSteps(journal: any, db: DatabaseSync, fn: () => void) {
  return statements(journal, fn).filter((q) => q.includes(OUTBOX)).flatMap((q) => plan(db, q).filter((d) => d.includes(OUTBOX)));
}

describe("offline conversation admission and claim cost", () => {
  it("matches a full recount in every outbox state and keeps the limit exact", () => {
    withHost(4, (host) => {
      const a = host.ws(A).conversation, b = host.ws(B).conversation, db: DatabaseSync = host.ws(A).store.db;
      const user = host.who(A).user, service = host.who(A).service;
      const seen = new Set<string>();
      const same = () => {
        const c = a.counts();
        expect({ retained: c.retained, unresolved: c.unresolved, uncertain: c.uncertain, charged: c.charged }).toEqual(recount(db));
        for (const r of rows(db)) seen.add(r.state + (r.attempts > 0 ? ":issued" : ""));
      };
      const enqueue = (key: string) => a.enqueue(host.msg(A, B, key, "admission"), user).original_id as string;

      // An empty store reports numbers, never null.
      expect(a.counts()).toMatchObject({ retained: 0, unresolved: 0, uncertain: 0, charged: 0 });
      same();

      // applied: a full round trip releases its slot and stays retained.
      const applied = enqueue("applied");
      same();
      const lease = a.claim(service);
      expect(lease.packet.reference.original_id).toBe(applied);
      same();
      a.settle(applied, b.receive(lease.packet, service), host.who(B).service);
      same();

      // no_effect at the source: cancelled before any claim.
      a.cancel(enqueue("unissued"), user);
      same();

      // unknown: cancelled after a claim, so it stays charged and uncertain.
      const issued = enqueue("issued");
      expect(a.claim(service).packet.reference.original_id).toBe(issued);
      expect(a.cancel(issued, user).status).toBe("UNKNOWN");
      same();
      expect(a.counts()).toMatchObject({ retained: 3, unresolved: 1, uncertain: 1 });

      // leased and queued, both unresolved; only the lease is uncertain.
      enqueue("leased");
      expect(a.claim(service)).not.toBeNull();
      enqueue("queued");
      same();
      expect(a.counts()).toMatchObject({ retained: 5, unresolved: 3, uncertain: 2 });

      // The limit is 4. One slot is left, then admission refuses.
      enqueue("last-slot");
      same();
      const before = rows(db);
      expect(() => enqueue("over")).toThrow("OFFLINE_CAPACITY");
      expect(rows(db)).toEqual(before);

      // no_effect at the recipient: the sealed original releases exactly one slot.
      expect(host.worker.reconcileConversation(A, issued, user, "seal_if_uncommitted", host.who(B).seal).status).toBe("ORIGINAL_NO_EFFECT");
      same();
      enqueue("reused-slot");
      same();
      expect(() => enqueue("over-again")).toThrow("OFFLINE_CAPACITY");
      expect(a.counts()).toMatchObject({ retained: 7, unresolved: 4, uncertain: 1, charged: 4 });

      expect([...seen].sort()).toEqual(["applied:issued", "leased:issued", "no_effect", "no_effect:issued", "queued", "unknown:issued"]);
    });
  });

  it("refuses at the retention limit even when no original is unresolved", () => {
    withDir((dir) => {
      const scope = { project_ref: "project-a", room_ref: "room-a" }, target = { project_ref: "project-b", room_ref: "room-b" };
      const store = new SqliteWorkbenchStore(join(dir, "a.sqlite"), scope, () => 1000);
      try {
        const journal = new ConversationJournal<object>(store, () => true, { capacity: 2, retention: 3 });
        const subject = {};
        const request = (key: string) => ({ version: CONVERSATION_VERSION, source: scope, target, actor: "actor", thread: "retention", original_key: key, grant: { ref: "grant", epoch: 1 }, expires_at_ms: 5000, text: "retained", reply_to: null } as const);
        for (const key of ["one", "two", "three"]) journal.cancel(journal.enqueue(request(key), subject).original_id, subject);
        expect(journal.counts()).toMatchObject({ retained: 3, unresolved: 0, uncertain: 0, charged: 0, capacity: 2, retention: 3 });
        expect(() => journal.enqueue(request("four"), subject)).toThrow("OFFLINE_CAPACITY");
        // An exact replay of a retained original is still answered.
        expect(journal.enqueue(request("two"), subject).original_id).toMatch(/^sha256:/);
        expect(journal.counts().retained).toBe(3);
      } finally {
        store.close();
      }
    });
  });

  it("counts from an index of unresolved originals, not from the retained packets", () => {
    withHost(8, (host) => {
      const a = host.ws(A).conversation, b = host.ws(B).conversation, db: DatabaseSync = host.ws(A).store.db;
      const user = host.who(A).user, service = host.who(A).service;
      // Retained, resolved history plus two unresolved originals.
      for (let i = 0; i < 24; i++) {
        const id = a.enqueue(host.msg(A, B, "history-" + i, "t" + (i % 3)), user).original_id;
        const lease = a.claim(service);
        a.settle(id, b.receive(lease.packet, service), host.who(B).service);
      }
      a.enqueue(host.msg(A, B, "open-1", "t0"), user);
      a.enqueue(host.msg(A, B, "open-2", "t1"), user);
      a.claim(service);

      expectIndexOnly(countPlans(a, db));
      // The whole admission path, for a new original and for an exact replay:
      // every step is a keyed search, except the two scans named above.
      const admitted = outboxSteps(a, db, () => a.enqueue(host.msg(A, B, "open-3", "t2"), user));
      const replayed = outboxSteps(a, db, () => a.enqueue(host.msg(A, B, "open-3", "t2"), user));
      expect(admitted.filter((d) => d.startsWith("SCAN ")).sort()).toEqual([UNRESOLVED_SCAN, RETAINED_COUNT].sort());
      expect(admitted.filter((d) => !d.startsWith("SCAN ")).every((d) => d.startsWith(`SEARCH ${OUTBOX} USING INDEX ${PRIMARY_KEY} (id=?)`))).toBe(true);
      expect(replayed).toEqual([`SEARCH ${OUTBOX} USING INDEX ${PRIMARY_KEY} (id=?)`]);
      a.cancel(a.enqueue(host.msg(A, B, "open-3", "t2"), user).original_id, user);
      // The index holds exactly the unresolved originals.
      const indexed = db.prepare(`SELECT count(*) n FROM ${OUTBOX} INDEXED BY ${INDEX} WHERE state NOT IN ('applied','no_effect')`).get() as { n: number };
      expect(indexed.n).toBe(2);
      expect(a.counts()).toMatchObject({ retained: 27, unresolved: 2, uncertain: 1, charged: 2 });
    });
  });

  it("selects the next original from an index of unresolved originals, in the same fair order", () => {
    withHost(8, (host) => {
      const a = host.ws(A).conversation, b = host.ws(B).conversation, db: DatabaseSync = host.ws(A).store.db;
      const user = host.who(A).user, service = host.who(A).service;
      const threads = ["t0", "t1", "t2"];
      // Retained, resolved history in every thread, then two queued originals per thread.
      // The persisted cursors: the last thread served, and the last original served in each thread.
      let lastThread = "";
      const lastIn: Record<string, string> = { t0: "", t1: "", t2: "" };
      for (let i = 0; i < 18; i++) {
        const t = threads[i % 3], id = a.enqueue(host.msg(A, B, "history-" + i, t), user).original_id;
        const lease = a.claim(service);
        a.settle(id, b.receive(lease.packet, service), host.who(B).service);
        lastThread = t; lastIn[t] = id;
      }
      const queued: Record<string, string[]> = { t0: [], t1: [], t2: [] };
      for (let i = 0; i < 6; i++) queued[threads[i % 3]].push(a.enqueue(host.msg(A, B, "queued-" + i, threads[i % 3]), user).original_id);
      // The documented rotation, recomputed here: the next thread after the
      // cursor that has eligible work, then the next original after that
      // thread's cursor, each wrapping around.
      const after = (sorted: string[], cursor: string) => sorted.find((x) => x > cursor) ?? sorted[0];
      const rotation = (pending: Record<string, string[]>, thread: string, inside: Record<string, string>) => {
        const order: string[] = [];
        for (;;) {
          const open = threads.filter((t) => pending[t].length > 0);
          if (open.length === 0) return order;
          thread = after(open, thread);
          const id = after([...pending[thread]].sort(), inside[thread]);
          inside[thread] = id;
          pending[thread] = pending[thread].filter((x) => x !== id);
          order.push(id);
        }
      };
      const copy = () => ({ t0: [...queued.t0], t1: [...queued.t1], t2: [...queued.t2] });
      const expected = rotation(copy(), lastThread, lastIn);
      expect(expected.slice(0, 3).map((id) => threads.find((t) => queued[t].includes(id)))).toEqual(threads);

      const selections = new Set<string>(), served: string[] = [];
      const record = (fn: () => void) => {
        for (const q of statements(a, fn)) if (/^SELECT (thread|id,thread) FROM /.test(q)) selections.add(q);
      };
      for (let i = 0; i < 6; i++) record(() => served.push(a.claim(service).packet.reference.original_id));
      expect(served).toEqual(expected);
      record(() => expect(a.claim(service)).toBeNull());
      // Every lease is now due for one observation, again one per thread per
      // round. An original that was never issued has nothing to observe.
      a.enqueue(host.msg(A, B, "unissued", "t1"), user);
      const observed: string[] = [];
      for (let i = 0; i < 6; i++) record(() => observed.push(a.nextObservation(service).original_id));
      expect(observed).toEqual(rotation(copy(), "", { t0: "", t1: "", t2: "" }));
      record(() => expect(a.nextObservation(service)).toBeNull());

      // Both lanes ran both selections: the next thread, then the next original inside it.
      for (const lane of ["observe_due<=?", "due<=?"]) for (const shape of ["SELECT thread FROM ", "SELECT id,thread FROM "]) {
        expect([...selections].some((q) => q.startsWith(shape) && q.includes(" " + lane))).toBe(true);
      }
      for (const q of selections) {
        const steps = plan(db, q).filter((d) => d.includes(OUTBOX));
        expect(steps.length).toBeGreaterThan(0);
        // SQLite may pick either partial index; both hold unresolved originals only.
        for (const step of steps) expect(step).toMatch(UNRESOLVED_INDEX);
      }
      // Inside one thread the selection follows the (thread,id) order of its own index.
      expect([...selections].filter((q) => q.startsWith("SELECT id,thread FROM ")).every((q) => plan(db, q).some((d) => d.includes(THREAD_INDEX)))).toBe(true);
      expect(a.counts()).toMatchObject({ retained: 25, unresolved: 7, uncertain: 6 });
    });
  });

  it("adds the indexes to a store written before it existed, without changing a row", () => {
    withHost(8, (host, dir) => {
      const user = host.who(A).user, service = host.who(A).service;
      const fill = () => {
        const a = host.ws(A).conversation, b = host.ws(B).conversation;
        const id = a.enqueue(host.msg(A, B, "old-applied", "old"), user).original_id;
        const lease = a.claim(service);
        a.settle(id, b.receive(lease.packet, service), host.who(B).service);
        a.enqueue(host.msg(A, B, "old-queued", "old"), user);
        a.enqueue(host.msg(A, B, "old-leased", "other"), user);
        a.claim(service);
      };
      fill();
      const expected = host.ws(A).conversation.counts();
      const dump = (db: DatabaseSync) => db.prepare(`SELECT * FROM ${OUTBOX} ORDER BY id`).all();
      const before = dump(host.ws(A).store.db);
      host.close();

      // The earlier schema: the same table without the unresolved index.
      const raw = new DatabaseSync(join(dir, "workspace-0.sqlite"));
      try {
        for (const name of [INDEX, THREAD_INDEX]) {
          raw.exec(`DROP INDEX ${name}`);
          expect(raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)).toBeUndefined();
        }
      } finally {
        raw.close();
      }

      host.reopen();
      const a = host.ws(A).conversation, db: DatabaseSync = host.ws(A).store.db;
      for (const name of [INDEX, THREAD_INDEX]) expect(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name)).toBeDefined();
      expect(dump(db)).toEqual(before);
      expect(a.counts()).toEqual(expected);
      expect(a.counts()).toMatchObject(recount(db));
      expectIndexOnly(countPlans(a, db));
      // Once its lease has expired, the retained lease is served again, and so is the queued original.
      host.advance(200);
      expect([a.claim(service).attempt, a.claim(service).attempt].sort()).toEqual([1, 2]);
      expect(a.claim(service)).toBeNull();
      expect((db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check).toBe("ok");
    });
  });
});
