import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { crossWorkspaceResearchExchange } from "../src/core/research-cross-workspace.mjs";
import { canonicalJson } from "../src/core/research-exchange.mjs";

const H = (s: string): string =>
  "sha256:" + createHash("sha256").update(s).digest("hex");
const P = (owner_id: string, project_id: string) => ({
  owner_id,
  project_id,
  wallet_public_key: "fixture-" + owner_id,
});
const A = P("owner-a", "project-a");
const B = P("owner-b", "project-b");
const C = P("owner-c", "project-c");
const room = (p: { owner_id: string; project_id: string }, room_id: string, revision = 1) => ({
  owner_id: p.owner_id,
  project_id: p.project_id,
  room_id,
  revision,
});
const a = room(A, "main");
const b = room(B, "contributor");
const c = room(C, "outside");
const spec = {
  version: "spawn.research.cross-workspace.v1",
  assignment: { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" },
  coordinator: a,
  participant: b,
  thread_ref: "thread",
  expires_at_ms: 90000,
};

type Binding = { session_ref: string; session_epoch: number; scope: unknown; expires_at_ms: number };

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "research-cross-corrupt-"));
  let db: DatabaseSync | null = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sql: any = null;
  let clock = 1000;
  let sa: Binding | null = null;
  let sb: Binding | null = null;
  let sc: Binding | null = null;
  const observed: string[] = [];
  const workspaceRooms = new Map<string, unknown>();
  const makeBinding = (p: { owner_id: string; project_id: string }, n: number): Binding => ({
    session_ref: "session-" + p.owner_id + "-" + n,
    session_epoch: 1,
    scope: { owner_id: p.owner_id, project_id: p.project_id },
    expires_at_ms: 100000,
  });
  function open() {
    db = new DatabaseSync(join(dir, "auth.sqlite"));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sql = { exec: (q: string, ...p: any[]) => (db as unknown as DatabaseSync).prepare(q).all(...p) };
    (db as DatabaseSync).exec(
      "CREATE TABLE IF NOT EXISTS fixture_sessions(ref TEXT PRIMARY KEY,body TEXT NOT NULL)",
    );
  }
  function install(p: { owner_id: string; project_id: string }, n: number) {
    const binding = makeBinding(p, n);
    (db as unknown as DatabaseSync)
      .prepare("INSERT INTO fixture_sessions VALUES(?,?)")
      .run(binding.session_ref, JSON.stringify({ principal: p, binding, active: true }));
    return binding;
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function resolve(s: any) {
    const row = (db as unknown as DatabaseSync)
      .prepare("SELECT body FROM fixture_sessions WHERE ref=?")
      .get(s.session_ref) as { body: string } | undefined;
    const record = row && JSON.parse(row.body);
    if (!record?.active || !(record.binding.expires_at_ms > clock)) throw Error("UNAUTHENTICATED");
    return { principal: record.principal, binding: record.binding };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function transaction(bindings: any[], fn: (xs: any[]) => unknown) {
    (db as unknown as DatabaseSync).exec("BEGIN IMMEDIATE");
    try {
      const current = bindings.map(resolve);
      const v = fn(current);
      (db as unknown as DatabaseSync).exec("COMMIT");
      return v;
    } catch (e) {
      (db as unknown as DatabaseSync).exec("ROLLBACK");
      throw e;
    }
  }
  const auth = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withCurrentManagedSession(s: unknown, b: any, fn: (x: any) => unknown) {
      if (s !== sql) throw Error("SQL_MISMATCH");
      return transaction([b], (xs) => fn(xs[0]));
    },
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    withCurrentManagedSessions(s: unknown, bs: any[], fn: (xs: any[]) => unknown) {
      if (s !== sql) throw Error("SQL_MISMATCH");
      return transaction(bs, fn);
    },
  };
  const roomKey = (x: { owner_id: string; project_id: string; room_id: string }) =>
    [x.owner_id, x.project_id, x.room_id].join("/");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function setRoom(x: any, extra: Record<string, unknown> = {}) {
    workspaceRooms.set(roomKey(x), { ...x, visibility: "public", kind: "research", ...extra });
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function observeRoom(current: any, expected: any) {
    if (current.principal.owner_id !== expected.owner_id) throw Error("ROOM_OWNER");
    if (current.principal.project_id !== expected.project_id) throw Error("ROOM_PROJECT");
    observed.push(roomKey(expected));
    const v = workspaceRooms.get(roomKey(expected));
    if (!v) throw Error("ROOM_NOT_FOUND");
    return structuredClone(v);
  }
  open();
  sa = install(A, 1);
  sb = install(B, 1);
  sc = install(C, 1);
  [a, b, c].forEach((x) => setRoom(x));
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const call = (binding: any, command: unknown, connected?: unknown) =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (crossWorkspaceResearchExchange as any)(
      { sql, auth, connected, hash: H, nativeReviewEnabled: true, noSecrets: (s: string) => !s.includes("SECRET_SENTINEL"), observeRoom, now: () => clock },
      binding,
      command,
    );
  const joinA = (s: unknown = spec) => call(sa, { operation: "join", spec: s });
  const joinB = (s: unknown = spec) => call(sb, { operation: "join", spec: s });
  const ready = async () => {
    const x = await joinA();
    const y = await joinB();
    if (x.exchange_id !== y.exchange_id) throw Error("EXCHANGE_MISMATCH");
    return x.exchange_id as string;
  };
  const send = (
    exchange_id: string,
    sequence = 1,
    reply_to: string | null = null,
    payload: unknown = { kind: "request", question_sha256: H("question") },
    extra: Record<string, unknown> = {},
  ) => ({
    operation: "send",
    exchange_id,
    original_key: "original-" + sequence,
    message_id: "message-" + sequence,
    sequence,
    reply_to,
    payload,
    ...extra,
  });
  const read = (exchange_id: string, delivery_id: string) => ({ operation: "read", exchange_id, delivery_id });
  const close = () => {
    (db as unknown as DatabaseSync | null)?.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    call,
    joinA,
    joinB,
    ready,
    send,
    read,
    close,
    get db() {
      return db as unknown as DatabaseSync;
    },
    get sa() {
      return sa as unknown as Binding;
    },
    get sb() {
      return sb as unknown as Binding;
    },
    get sc() {
      return sc as unknown as Binding;
    },
  };
}

async function acceptedExchange(h: ReturnType<typeof setup>) {
  const id = await h.ready();
  const r = await h.call(h.sa, h.send(id));
  await h.call(h.sb, h.read(id, (r as { delivery_id: string }).delivery_id));
  await h.call(h.sb, h.send(id, 2, "message-1", { kind: "accept", reason: "Accepted" }));
  return id;
}

describe("research-cross-workspace corrupt stored rows", () => {
  it("reports an unparsable stored thread row as RESEARCH_CROSS_CORRUPT", async () => {
    const h = setup();
    try {
      const id = await acceptedExchange(h);
      h.db.prepare("UPDATE research_thread_v1 SET body='not json{'").run();
      await expect(
        h.call(h.sb, { operation: "participant_assignment", exchange_id: id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("reports an unparsable stored original packet as RESEARCH_CROSS_CORRUPT", async () => {
    const h = setup();
    try {
      const review = {
        author_exchange_id: H("author"),
        run_id: "run-1",
        agent_id: "agent-1",
        agent_version: 1,
        artifact_id: "artifact-1",
        artifact_revision: 1,
        source_sha256: H("source"),
        statement_sha256: H("statement"),
        checker_policy_sha256: H("policy"),
      };
      const reviewSpec = { ...spec, review };
      const question_sha256 = H(
        canonicalJson({
          version: "spawn.research.public-native-candidate.v1",
          assignment: spec.assignment,
          source: a,
          producer: review,
        }),
      );
      const x = await h.joinA(reviewSpec);
      const y = await h.joinB(reviewSpec);
      if (x.exchange_id !== y.exchange_id) throw Error("EXCHANGE_MISMATCH");
      const id = x.exchange_id as string;
      const r = await h.call(h.sa, h.send(id, 1, null, { kind: "request", question_sha256 }));
      await h.call(h.sb, h.read(id, (r as { delivery_id: string }).delivery_id));
      await h.call(h.sb, h.send(id, 2, "message-1", { kind: "accept", reason: "Accepted" }));
      // The review branch re-reads the seq-1 original packet from the outbox.
      h.db
        .prepare("UPDATE research_outbox_v1 SET packet='not json{' WHERE seq=1")
        .run();
      await expect(
        h.call(h.sb, { operation: "participant_review_assignment", exchange_id: id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("reports an unparsable stored accept packet as RESEARCH_CROSS_CORRUPT", async () => {
    const h = setup();
    try {
      const id = await acceptedExchange(h);
      // The accept packet is the seq-2 outbox row of a non-review exchange.
      // On the pre-fix branch SQLite's json_extract scan throws `malformed
      // JSON` on this row before parseStored() ever runs.
      h.db
        .prepare("UPDATE research_outbox_v1 SET packet='not json{' WHERE seq=2")
        .run();
      await expect(
        h.call(h.sb, { operation: "participant_assignment", exchange_id: id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("reports an unparsable stored seq-1 packet on a non-review exchange as RESEARCH_CROSS_CORRUPT", async () => {
    const h = setup();
    try {
      const id = await acceptedExchange(h);
      // The json_extract scan reads every outbox row in the thread, so a
      // corrupt seq-1 row also escaped as `malformed JSON` on a non-review
      // exchange even though only the accept row is selected.
      h.db
        .prepare("UPDATE research_outbox_v1 SET packet='not json{' WHERE seq=1")
        .run();
      await expect(
        h.call(h.sb, { operation: "participant_assignment", exchange_id: id }),
      ).rejects.toThrow("RESEARCH_CROSS_CORRUPT");
    } finally {
      h.close();
    }
  });

  it("still finds the accept row in a sound thread with more than two outbox rows", async () => {
    const h = setup();
    try {
      const id = await acceptedExchange(h);
      await h.call(h.sb, h.send(id, 3, "message-2", { kind: "progress", text: "Working" }));
      const result = await h.call(h.sb, { operation: "participant_assignment", exchange_id: id });
      expect(typeof (result as { acceptance_sha256: string }).acceptance_sha256).toBe("string");
      expect((result as { acceptance_sha256: string }).acceptance_sha256.startsWith("sha256:")).toBe(true);
    } finally {
      h.close();
    }
  });
});
