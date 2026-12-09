import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
// @ts-expect-error -- untyped ESM helper
import { ResearchGitHandoff, nativeResearchGitHandoff, researchGitConsent } from "../src/core/research-git-handoff.mjs";
import { SqliteWorkbenchStore, ResearchWorkbenchQueue } from "../src/core/offline-workbench.mjs";
// @ts-expect-error -- untyped ESM helper
import { createResearchParticipationAuthority } from "../src/core/research-participation-authority.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const hash = (data: string | Uint8Array) =>
  `sha256:${createHash("sha256").update(data).digest("hex")}` as const;
const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function historical(paths: string[]) {
  const author = { owner_id: "owner-a", project_id: "project-a", room_id: "room-a" };
  const recipient = { owner_id: "owner-b", project_id: "project-b", room_id: "room-b" };
  const assignment = { agenda_id: "agenda", question_id: "question", assignment_id: "assignment" };
  const files = paths.map((path, index) => ({ path, bytes: new TextEncoder().encode(`retained text ${index}\n`) }));
  const source = {
    kind: "git", repo_ref: "repo", base: "1".repeat(40), commit: "2".repeat(40), tree: "3".repeat(40),
    files: files.map(file => ({ path: file.path, sha256: hash(file.bytes), size_bytes: file.bytes.length })),
  };
  const root = {
    exchange_id: hash("exchange"), acceptance_sha256: hash("accepted"), assignment,
    author: { ...author, revision: 1 }, recipient: { ...recipient, revision: 1 },
    expires_at_ms: 50_000, active: true,
  };
  const spec = {
    version: "spawn.research.git-grant.v1", exchange_id: root.exchange_id, assignment,
    author: root.author, recipient: root.recipient, candidate_sha256: hash("candidate"), source, expires_at_ms: 40_000,
  };
  const ref = hash(wire.canonicalJson([spec, root.acceptance_sha256]));
  const selection = {
    ref, epoch: 1, state: "active", assignment, candidate_sha256: spec.candidate_sha256,
    author, recipient, source, policy_sha256: root.acceptance_sha256, expires_at_ms: 40_000, retain_until_ms: 40_000,
  };
  const manifest = {
    version: "spawn.research.git-snapshot.v1", selection_ref: ref, selection_epoch: 1,
    assignment, candidate_sha256: spec.candidate_sha256, author, recipient, source,
    policy_sha256: root.acceptance_sha256, retain_until_ms: 40_000,
  };
  const snapshot = hash(wire.canonicalJson(manifest));
  const payload = {
    kind: "request", purpose: "research", question_sha256: hash("question"), input: source,
    capability: null, parent_thread: null,
    budget: { mode: "external_self", payer_ref: author.owner_id, cap_micro_usd: null, authorization_ref: null },
  };
  const from = { room_ref: author.room_id, project_ref: author.project_id };
  const to = { room_ref: recipient.room_id, project_ref: recipient.project_id };
  const envelope = {
    version: wire.VERSION, assignment, source: from, target: to,
    actor: { principal_ref: author.owner_id, installation_ref: null, agent_ref: null },
    message_id: "message", thread_id: "thread", reply_to: null, sequence: 1, original_key: "original",
    grant: { ref: "grant", epoch: 1 },
    disclosure: { decision_ref: "disclosure", policy_sha256: hash("policy"), purpose: "research", recipient: to },
    expires_at_ms: 40_000, payload, payload_sha256: hash(wire.canonicalJson(payload)),
  };
  const envelope_sha256 = hash(wire.canonicalJson(envelope));
  const packet = {
    coordinator: from, previous_delivery_id: null, envelope, envelope_sha256,
    delivery_id: hash(JSON.stringify([JSON.stringify([from.project_ref, from.room_ref]), envelope_sha256, null])),
  };
  return { author, recipient, root, spec, selection, manifest, snapshot, source, files, from, to, packet, envelope };
}

function database() {
  const db = new DatabaseSync(":memory:");
  cleanup.push(() => db.close());
  return { db, sql: { exec: (query: string, ...args: unknown[]) => db.prepare(query).all(...args as never[]) } };
}

describe.each([
  ["reserved name", ["CON.txt"]],
  ["nonportable character", ["notes/a?b.txt"]],
  ["case-distinct originals", ["Notes.txt", "notes.txt"]],
] as const)("prior-writer research records: %s", (_label, paths) => {
  it("reads the original snapshot without changing its paths, content or digest", async () => {
    const f = historical([...paths]);
    const record = { manifest: f.manifest, files: f.files };
    const before = structuredClone(record);
    const open = vi.fn(() => { throw Error("retained read must not open the repository"); });
    const put = vi.fn();
    const handoff = new ResearchGitHandoff({
      wire, hashCanonical: hash, hashBytes: hash, now: () => 1000,
      resolveSelection: () => f.selection,
      resolveRead: () => ({
        ref: f.selection.ref, epoch: 1, state: "active", assignment: f.selection.assignment,
        candidate_sha256: f.selection.candidate_sha256, recipient: f.recipient,
        snapshot_sha256: f.snapshot, expires_at_ms: 40_000,
      }),
      retained: { get: async () => record, putIfAbsent: put }, readRevision: open,
    });
    const result = await handoff.read(f.selection.ref, 1, {});
    expect(result).toEqual({ snapshot_sha256: f.snapshot, candidate_sha256: f.selection.candidate_sha256, source: f.source, files: f.files });
    expect(record).toEqual(before);
    await expect(handoff.capture(f.selection.ref, 1, {})).rejects.toThrow("RESEARCH_GIT_SOURCE");
    expect(open).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("reads and revokes a prior consent while refusing fresh grant or capture admission", () => {
    const f = historical([...paths]);
    const { db, sql } = database();
    db.exec("CREATE TABLE research_git_consents_v1(exchange_id TEXT PRIMARY KEY,ref TEXT NOT NULL UNIQUE,recipient TEXT NOT NULL,expires INTEGER NOT NULL,offered INTEGER NOT NULL,accepted INTEGER NOT NULL,revoked INTEGER NOT NULL)");
    db.prepare("INSERT INTO research_git_consents_v1 VALUES(?,?,?,?,1,1,0)")
      .run(f.root.exchange_id, f.selection.ref, wire.canonicalJson(f.spec.recipient), f.spec.expires_at_ms);
    const context = { sql, canonicalJson: wire.canonicalJson, hash, now: () => 1000, principal: f.recipient, root: f.root };
    const before = db.prepare("SELECT * FROM research_git_consents_v1").get();
    expect(researchGitConsent(context, { operation: "read", spec: f.spec })).toEqual(f.selection);
    expect(db.prepare("SELECT * FROM research_git_consents_v1").get()).toEqual(before);
    for (const operation of ["offer", "accept", "capture"]) {
      expect(() => researchGitConsent(context, { operation, spec: f.spec })).toThrow("RESEARCH_GIT_SOURCE");
    }
    const altered = { ...f.spec, source: { ...f.source, files: [...f.source.files].reverse() } };
    if (f.files.length > 1) {
      expect(() => researchGitConsent(context, { operation: "read", spec: altered })).toThrow("RESEARCH_GIT_SELECTION");
    }
    expect(researchGitConsent(context, { operation: "revoke", spec: f.spec }).state).toBe("revoked");
    expect(db.prepare("SELECT * FROM research_git_consents_v1").get()).toEqual({ ...before, revoked: 1 });
    expect(() => researchGitConsent(context, { operation: "read", spec: f.spec })).toThrow("RESEARCH_GIT_REVOKED");
  });

  it("reads recipient-local SQLite snapshots without opening or rewriting the repository", async () => {
    const f = historical([...paths]);
    const { db, sql } = database();
    db.exec("CREATE TABLE research_git_snapshots_v1(ref TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL,snapshot TEXT,manifest TEXT); CREATE TABLE research_git_chunks_v1(ref TEXT NOT NULL,path TEXT NOT NULL,position INTEGER NOT NULL,bytes BLOB NOT NULL,PRIMARY KEY(ref,path,position))");
    const manifest = wire.canonicalJson(f.manifest);
    db.prepare("INSERT INTO research_git_snapshots_v1 VALUES(?,?,?,?,0,?,?)")
      .run(f.selection.ref, f.recipient.owner_id, f.recipient.project_id, 40_000, f.snapshot, manifest);
    for (const file of f.files) db.prepare("INSERT INTO research_git_chunks_v1 VALUES(?,?,0,?)").run(f.selection.ref, file.path, file.bytes);
    const principal = { owner_id: f.recipient.owner_id, project_id: f.recipient.project_id };
    const authority = { principal, assertSqlAuthority: () => {} };
    const open = vi.fn(() => { throw Error("retained read must not open the repository"); });
    const host = {
      sql, wire, hash, hashBytes: hash,
      workspace: { ...authority, nowTimestamp: () => 1000, readWithSession: (_binding: unknown, work: () => unknown) => work() },
      rooms: { ...authority, get: () => ({ ...f.spec.recipient, kind: "research", visibility: "public", privacy: false, workspace_access_policy: "members" }) },
      availableRepo: { author: f.spec.author, source: f.source, open },
      pullConsent: async () => f.selection, scheduleCleanup: async () => {},
    };
    const result = await nativeResearchGitHandoff(host, { scope: principal }, { operation: "read", spec: f.spec });
    expect(result.source).toEqual(f.source);
    expect(result.files).toEqual(f.files);
    expect(result.snapshot_sha256).toBe(f.snapshot);
    expect(db.prepare("SELECT manifest FROM research_git_snapshots_v1").get()).toEqual({ manifest });
    expect(open).not.toHaveBeenCalled();
  });

  it("preserves stored transport reads, exact replays and receipt observation while refusing new admission", () => {
    const f = historical([...paths]);
    const sourceStore = new SqliteWorkbenchStore(":memory:", f.from, () => 1000);
    const targetStore = new SqliteWorkbenchStore(":memory:", f.to, () => 1000);
    cleanup.push(() => sourceStore.close(), () => targetStore.close());
    // Synthetic authority; this case proves storage compatibility, not real host authorization.
    const source = new ResearchWorkbenchQueue(sourceStore, () => true, () => true);
    const target = new ResearchWorkbenchQueue(targetStore, () => true, () => true);
    expect(() => source.transport.append(f.envelope, {})).toThrow("RESEARCH_INVALID");
    expect(() => target.transport.receive(f.packet, {})).toThrow("RESEARCH_INVALID");
    const body = JSON.stringify(f.packet);
    const ns = (endpoint: typeof f.from) => JSON.stringify([endpoint.project_ref, endpoint.room_ref]);
    sourceStore.sql.exec("INSERT INTO research_outbox_v1 VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", ns(f.from), f.packet.delivery_id,
      hash(wire.originalScope(f.envelope as wire.Envelope)), "thread", 1, "message", ns(f.to), body, "leased", 1, 5, 0);
    targetStore.sql.exec("INSERT INTO research_inbox_v1 VALUES(?,?,?,?,?,?)", ns(f.to), f.packet.delivery_id, ns(f.from), "thread", 1, body);
    const receipt = { delivery_id: f.packet.delivery_id, envelope_sha256: f.packet.envelope_sha256 };
    expect(target.transport.read(f.packet.delivery_id, {})).toEqual(f.envelope);
    expect(source.transport.status(f.packet.delivery_id, {}).state).toBe("leased");
    expect(source.transport.append(f.envelope, {})).toEqual(receipt);
    expect(target.transport.receive(f.packet, {})).toEqual(receipt);
    expect(target.observe({ ...receipt, coordinator: f.from, target: f.to }, {})).toEqual({ ...receipt, status: "APPLIED", receipt });
    expect(source.transport.acknowledge(receipt, {})).toEqual(receipt);
    expect(Array.from(sourceStore.sql.exec("SELECT packet FROM research_outbox_v1"))).toEqual([{ packet: body }]);
    expect(Array.from(targetStore.sql.exec("SELECT packet FROM research_inbox_v1"))).toEqual([{ packet: body }]);
  });

  it("keeps historical recovery behind current participant and service authority", () => {
    const f = historical([...paths]);
    const binding = (scope: typeof f.author, endpoint: typeof f.from) => ({
      ...scope, endpoint, actor: { principal_ref: scope.owner_id, installation_ref: null, agent_ref: null },
      agent_id: null, installation_id: null, installation_epoch: null,
    });
    const sender = binding(f.author, f.from), recipient = binding(f.recipient, f.to);
    const grant = {
      ref: f.envelope.grant.ref, epoch: 1, sender, recipient, assignment: f.envelope.assignment,
      thread_id: f.envelope.thread_id, coordinator: f.packet.coordinator, purpose: "research", kinds: ["request"],
      state: "active", expires_at_ms: 40_000, funding_mode: "external_self", payer_ref: sender.actor.principal_ref,
    };
    let authorized = true;
    const ports = {
      readGrant: () => grant,
      readDisclosure: () => ({
        ref: f.envelope.disclosure.decision_ref, state: "active", grant_ref: grant.ref, grant_epoch: 1,
        assignment: grant.assignment, recipient, purpose: "research", policy_sha256: f.envelope.disclosure.policy_sha256,
        payload_sha256: f.envelope.payload_sha256, envelope_sha256: f.packet.envelope_sha256, expires_at_ms: 40_000,
      }),
      resolveCaller: (subject: string) => {
        const selected = subject === "sender" ? sender : recipient;
        return { kind: "native", principal: selected, room_id: selected.room_id, agent_id: null, session: { scope: selected, expires_at_ms: 40_000 } };
      },
      ownsRoom: () => authorized,
      sessionFence: () => ({ assertCurrent: () => {} }),
      authenticateService: () => authorized,
      authorizeRecovery: () => authorized,
      grantCurrent: () => authorized,
      disclosureCurrent: () => authorized,
    };
    const gate = createResearchParticipationAuthority(wire, hash, ports, () => 1000);
    for (const action of ["ack", "receive_replay"]) expect(gate(action, "service", f.packet)).toBe(true);
    for (const action of ["status", "append_replay"]) expect(gate(action, "sender", f.packet)).toBe(true);
    expect(gate("read", "recipient", f.packet)).toBe(true);
    for (const action of ["append", "receive", "dispatch"]) expect(gate(action, "service", f.packet)).toBe(false);
    authorized = false;
    for (const action of ["ack", "receive_replay", "status", "append_replay", "read"]) expect(gate(action, "recipient", f.packet)).toBe(false);
  });
});
