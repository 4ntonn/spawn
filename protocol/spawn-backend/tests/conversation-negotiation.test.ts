import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type NegotiationAccess,
  type NegotiationAction,
  type Principal,
  type ConversationCapability,
} from "../src/core/conversation-negotiation.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import type { Digest } from "../src/core/research-exchange.mjs";

// Synthetic two-project host. Subjects are opaque objects; the host resolves
// them to principals. A message or request never names its own author.
type Subject = Readonly<{ handle: string }>;
const HOST = { project_ref: "conversation-host", room_ref: "host" };
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const B2: Principal = { project_ref: "project-b", installation_ref: "inst-b-private" };
const C: Principal = { project_ref: "project-c", installation_ref: "inst-c" };
// Same installation id as A under another project: a different principal.
const FORGED: Principal = { project_ref: "project-c", installation_ref: "inst-a" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => {
  const s = Object.freeze({ handle: principalKey(p) });
  subjects.set(s, p);
  return s;
};
const sa = as(A), sb = as(B), sb2 = as(B2), sc = as(C), sforged = as(FORGED);
const unknownSubject: Subject = Object.freeze({ handle: "nobody" });

type Denial = (cap: ConversationCapability, action: NegotiationAction, p: Principal, id: string | null) => boolean;
function host(deny: Denial = () => false): NegotiationAccess<Subject> & { deny: Denial } {
  const access = {
    deny,
    identify: (s: Subject) => subjects.get(s) ?? null,
    authorize: (cap: ConversationCapability, action: NegotiationAction, p: Principal, id: string | null) => !access.deny(cap, action, p, id),
  };
  return access;
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function scratch() { const d = mkdtempSync(join(tmpdir(), "conv-negotiation-")); dirs.push(d); return join(d, "host.sqlite"); }
let clock = 1_800_000_000_000;
function openHost(path = ":memory:", access = host()) {
  const store = new SqliteWorkbenchStore(path, HOST, () => clock);
  return { store, conv: new ConversationNegotiation<Subject>(store, access), access };
}
function errorOf(fn: () => unknown): string {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(Error); expect(e).not.toBeInstanceOf(TypeError); return (e as Error).message; }
  throw Error("expected a refusal");
}
const fakeDigest = (c: string) => ("sha256:" + c.repeat(64)) as Digest;
const terms = { purpose: "Plan one synthetic research note together" };
const scope = { title: "Synthetic note", deliverable: "One paragraph", acceptance_criteria: ["Cites the shared transcript"] };

/** A and B registered publicly, B2 privately; A has invited B and B joined. */
function activePair(conv: ConversationNegotiation<Subject>) {
  conv.registerTarget({ target_ref: "room-a", visibility: "public", label: "Room A" }, sa);
  conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
  conv.registerTarget({ target_ref: "room-b-private", visibility: "private", label: "Private B" }, sb2);
  const opened = conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms }, sa);
  conv.join(opened.conversation_id, opened.terms_sha256, sb);
  return opened.conversation_id;
}

describe("conversation negotiation: invite -> agreement -> message -> scoped request -> accepted result", () => {
  it("runs the whole flow between two projects on real SQLite storage", () => {
    const { store, conv } = openHost();
    try {
      conv.registerTarget({ target_ref: "room-a", visibility: "public", label: "Room A" }, sa);
      conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
      const opened = conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms }, sa);
      // Reopening the same pair, from either side, reuses the thread.
      expect(conv.open({ idempotency_key: "open-2", target_ref: "room-b", terms }, sa).conversation_id).toBe(opened.conversation_id);
      const invite = conv.listConversations(sb).items;
      expect(invite).toEqual([{ conversation_id: opened.conversation_id, state: "invited", membership: "invited", counterpart: A, terms, terms_sha256: opened.terms_sha256 }]);
      expect(conv.join(opened.conversation_id, opened.terms_sha256, sb).state).toBe("active");
      expect(conv.open({ idempotency_key: "open-b", target_ref: "room-a", terms }, sb).conversation_id).toBe(opened.conversation_id);

      const id = opened.conversation_id;
      const m1 = conv.send({ conversation_id: id, idempotency_key: "m1", body: "Shall we write the note?" }, sa);
      const m2 = conv.send({ conversation_id: id, idempotency_key: "m1", body: "Yes, one paragraph." }, sb);
      expect([m1.seq, m2.seq]).toEqual([1, 2]);
      const page = conv.read(id, { limit: 1 }, sb);
      expect(page.items.map(m => [m.seq, m.author])).toEqual([[1, A]]);
      expect(page.next_after_seq).toBe(1);
      expect(conv.read(id, { after_seq: 1 }, sa).items.map(m => m.body)).toEqual(["Yes, one paragraph."]);

      expect(conv.agree(id, m2.transcript_hash, sa).agreed).toBe(false);
      expect(conv.agree(id, m2.transcript_hash, sb).agreed).toBe(true);
      const req = conv.request({ conversation_id: id, idempotency_key: "r1", transcript_hash: m2.transcript_hash, scope }, sa);
      expect(req.agreed_transcript).toBe(m2.transcript_hash);
      expect(conv.requestStatus(req.request_id, sb)).toMatchObject({ state: "requested", requester: A, responder: B, scope });

      const submitted = conv.submitResult(req.request_id, "The note, one paragraph.", sb);
      expect(submitted.state).toBe("submitted");
      expect(conv.acceptResult(req.request_id, submitted.result_sha256, sa)).toEqual({ request_id: req.request_id, state: "accepted", result_sha256: submitted.result_sha256 });
      // Accepting again is an exact replay, not a second transition.
      expect(conv.acceptResult(req.request_id, submitted.result_sha256, sa).state).toBe("accepted");
      expect(conv.requestStatus(req.request_id, sa)).toMatchObject({ state: "accepted", result: "The note, one paragraph." });
    } finally { store.close(); }
  });
});

describe("conversation negotiation conformance", () => {
  it("refuses cross-project reads and writes, including a forged installation id", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      const m = conv.send({ conversation_id: id, idempotency_key: "m1", body: "hello" }, sa);
      const req = conv.request.bind(conv);
      conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
      const r = req({ conversation_id: id, idempotency_key: "r1", transcript_hash: m.transcript_hash, scope }, sa);
      for (const outsider of [sc, sforged, unknownSubject]) {
        expect(errorOf(() => conv.read(id, {}, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "x", body: "intrude" }, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => conv.agree(id, m.transcript_hash, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => conv.join(id, conv.read(id, {}, sa).terms_sha256, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => req({ conversation_id: id, idempotency_key: "x", transcript_hash: m.transcript_hash, scope }, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => conv.requestStatus(r.request_id, outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
        expect(errorOf(() => conv.submitResult(r.request_id, "forged", outsider))).toBe("CONVERSATION_NOT_AUTHORIZED");
      }
      // The requester cannot answer its own request, the responder cannot accept.
      expect(errorOf(() => conv.submitResult(r.request_id, "self", sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      const s = conv.submitResult(r.request_id, "answer", sb);
      expect(errorOf(() => conv.acceptResult(r.request_id, s.result_sha256, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(conv.read(id, {}, sa).messages).toBe(1);
    } finally { store.close(); }
  });

  it("refuses reads and writes without participation or transcript agreement", () => {
    const { store, conv } = openHost();
    try {
      conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
      const opened = conv.open({ idempotency_key: "open-1", target_ref: "room-b", terms }, sa);
      const id = opened.conversation_id;
      // Invited but not joined: no history, no writes, no agreement.
      expect(errorOf(() => conv.read(id, {}, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "m", body: "hi" }, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      // The initiator cannot deliver a message before the invitee agrees to the terms.
      expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "m", body: "hi" }, sa))).toBe("CONVERSATION_STATE");
      expect(errorOf(() => conv.join(id, fakeDigest("0"), sb))).toBe("CONVERSATION_STALE_REVISION");
      conv.join(id, opened.terms_sha256, sb);

      const m1 = conv.send({ conversation_id: id, idempotency_key: "m1", body: "first" }, sa);
      const ask = (key: string, transcript_hash: Digest) => () => conv.request({ conversation_id: id, idempotency_key: key, transcript_hash, scope }, sa);
      expect(errorOf(ask("r0", m1.transcript_hash))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
      conv.agree(id, m1.transcript_hash, sa);
      expect(errorOf(ask("r1", m1.transcript_hash))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
      conv.agree(id, m1.transcript_hash, sb);
      // A later message makes the agreement stale.
      const m2 = conv.send({ conversation_id: id, idempotency_key: "m2", body: "one more thing" }, sb);
      expect(errorOf(ask("r2", m1.transcript_hash))).toBe("CONVERSATION_STALE_REVISION");
      expect(errorOf(ask("r3", m2.transcript_hash))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
      expect(errorOf(() => conv.agree(id, m1.transcript_hash, sa))).toBe("CONVERSATION_STALE_REVISION");
      expect(store.sql.exec("SELECT count(*) n FROM conversation_requests_v1")).toEqual([{ n: 0 }]);
    } finally { store.close(); }
  });

  it("recovers a lost acknowledgement after restart without duplicating the message or request", () => {
    const path = scratch();
    let { store, conv } = openHost(path);
    const id = activePair(conv);
    const sent = { conversation_id: id, idempotency_key: "m-lost-ack", body: "Exactly once, please." };
    const first = conv.send(sent, sa); // the caller never sees this receipt
    const m = conv.send({ conversation_id: id, idempotency_key: "m2", body: "ok" }, sb);
    conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
    const ask = { conversation_id: id, idempotency_key: "r-lost-ack", transcript_hash: m.transcript_hash, scope };
    const firstRequest = conv.request(ask, sa);
    store.close();

    ({ store, conv } = openHost(path));
    try {
      // The transcript has moved on since; the exact original still recovers.
      conv.send({ conversation_id: id, idempotency_key: "m3", body: "later" }, sb);
      expect(conv.send(sent, sa)).toEqual(first);
      expect(conv.request(ask, sa)).toEqual(firstRequest);
      expect(errorOf(() => conv.send({ ...sent, body: "Changed under the same key." }, sa))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      expect(errorOf(() => conv.request({ ...ask, scope: { ...scope, title: "Changed" } }, sa))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      const history = conv.read(id, {}, sb).items;
      expect(history.map(x => x.body)).toEqual(["Exactly once, please.", "ok", "later"]);
      expect(store.sql.exec("SELECT count(*) n FROM conversation_requests_v1")).toEqual([{ n: 1 }]);
      // A different caller using the same key is a different original.
      expect(conv.send({ ...sent, body: "B's own message" }, sb).seq).toBe(4);
    } finally { store.close(); }
  });

  it("does not leak private rooms, other conversations or invitee history through discovery", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      conv.send({ conversation_id: id, idempotency_key: "m1", body: "private between A and B" }, sa);
      for (const viewer of [sa, sb, sc]) {
        expect(conv.listTargets(viewer).targets.map(t => t.target_ref)).toEqual(["room-a", "room-b"]);
      }
      // A private room is unreachable from another project and indistinguishable from a missing one.
      const missing = errorOf(() => conv.open({ idempotency_key: "o", target_ref: "room-missing", terms }, sc));
      expect(missing).toBe("CONVERSATION_TARGET_UNAVAILABLE");
      expect(errorOf(() => conv.open({ idempotency_key: "o", target_ref: "room-b-private", terms }, sc))).toBe(missing);
      expect(errorOf(() => conv.open({ idempotency_key: "o2", target_ref: "room-b-private", terms }, sa))).toBe(missing);
      // Same project may reach it, and the new invitee sees terms but no history.
      const internal = conv.open({ idempotency_key: "o3", target_ref: "room-b-private", terms }, sb);
      const invitation = conv.listConversations(sb2).items[0];
      expect(invitation).toEqual({ conversation_id: internal.conversation_id, state: "invited", membership: "invited", counterpart: B, terms, terms_sha256: internal.terms_sha256 });
      // Outsiders see no conversations; a foreign id fails exactly like an unknown one.
      expect(conv.listConversations(sc)).toEqual({ items: [], next: null });
      expect(conv.listConversations(sa).items.map(x => x.conversation_id)).toEqual([id]);
      expect(errorOf(() => conv.read(id, {}, sc))).toBe(errorOf(() => conv.read("conv_unknown", {}, sc)));
      expect(errorOf(() => conv.requestStatus("req_unknown", sc))).toBe("CONVERSATION_NOT_AUTHORIZED");
    } finally { store.close(); }
  });

  it("revokes a member who leaves: no further reads, writes or replays", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      const sent = { conversation_id: id, idempotency_key: "m1", body: "before leaving" };
      conv.send(sent, sb);
      expect(conv.leave(id, sb)).toEqual({ conversation_id: id, state: "closed" });
      expect(errorOf(() => conv.read(id, {}, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(errorOf(() => conv.send(sent, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "m2", body: "anyone there?" }, sa))).toBe("CONVERSATION_STATE");
      expect(errorOf(() => conv.open({ idempotency_key: "reopen", target_ref: "room-b", terms }, sa))).toBe("CONVERSATION_TARGET_UNAVAILABLE");
      expect(conv.read(id, {}, sa).items.map(m => m.body)).toEqual(["before leaving"]);
      expect(conv.listConversations(sb).items).toEqual([]);
    } finally { store.close(); }
  });

  it("rechecks authority after the write and rolls back on revocation or a non-boolean answer", () => {
    const access = host();
    const { store, conv } = openHost(":memory:", access);
    try {
      const id = activePair(conv);
      let calls = 0;
      access.deny = (_cap, action) => action === "send" && ++calls > 1; // revoked between entry and commit
      expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "m1", body: "racing revocation" }, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      access.deny = (cap) => cap === "conversations:write";
      expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: "m1", body: "read-only" }, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(conv.read(id, {}, sa).messages).toBe(0);
      access.deny = () => false;
      // An asynchronous authority is not a synchronous grant.
      const asyncConv = new ConversationNegotiation<Subject>(store, { identify: access.identify, authorize: (async () => true) as unknown as NegotiationAccess<Subject>["authorize"] });
      expect(errorOf(() => asyncConv.read(id, {}, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(conv.send({ conversation_id: id, idempotency_key: "m1", body: "now allowed" }, sa).seq).toBe(1);
      expect(store.sql.exec("SELECT count(*) n FROM conversation_originals_v1 WHERE response LIKE '%msg_%'")).toEqual([{ n: 1 }]);
    } finally { store.close(); }
  });

  it("refuses changed results, malformed input and unbounded pages with typed codes", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      const m = conv.send({ conversation_id: id, idempotency_key: "m1", body: "hi" }, sa);
      conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
      const r = conv.request({ conversation_id: id, idempotency_key: "r1", transcript_hash: m.transcript_hash, scope }, sa);
      expect(errorOf(() => conv.acceptResult(r.request_id, fakeDigest("1"), sa))).toBe("CONVERSATION_STATE");
      const s = conv.submitResult(r.request_id, "answer", sb);
      expect(conv.submitResult(r.request_id, "answer", sb)).toEqual(s);
      expect(errorOf(() => conv.submitResult(r.request_id, "a different answer", sb))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      expect(errorOf(() => conv.acceptResult(r.request_id, fakeDigest("1"), sa))).toBe("CONVERSATION_STALE_REVISION");

      const inherited = Object.create({ body: "inherited" });
      Object.assign(inherited, { conversation_id: id, idempotency_key: "m9" });
      for (const bad of [
        inherited,
        { conversation_id: id, idempotency_key: "m9", body: "x", actor: "inst-a" },
        { conversation_id: id, idempotency_key: "m9", body: "x".repeat(4001) },
        { conversation_id: id, idempotency_key: "m9", body: "\uD800" },
        { conversation_id: id, idempotency_key: "key with space", body: "x" },
        null,
      ]) expect(errorOf(() => conv.send(bad as never, sa))).toBe("CONVERSATION_INVALID");
      expect(conv.send({ conversation_id: id, idempotency_key: "m9", body: "😀".repeat(4000) }, sa).seq).toBe(2);
      expect(errorOf(() => conv.read(id, { limit: 101 }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.read(id, { after_seq: 99 }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.read(id, { after_seq: -1 }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.listConversations(sa, { limit: 0 }))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.open({ idempotency_key: "o", target_ref: "room-b", terms: { purpose: "" } }, sa))).toBe("CONVERSATION_INVALID");
      // Limits are pinned to the store like the offline journal policy.
      expect(errorOf(() => new ConversationNegotiation<Subject>(store, host(), { pageSize: 10 }))).toBe("OFFLINE_POLICY_CHANGED");
      expect(errorOf(() => new ConversationNegotiation<Subject>(store, {} as never))).toBe("CONVERSATION_AUTHORITY_REQUIRED");
    } finally { store.close(); }
  });

  it("reports a damaged stored row as CONVERSATION_CORRUPT", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      store.sql.exec("UPDATE conversation_threads_v1 SET body=? WHERE id=?", "{bad", id);
      expect(errorOf(() => conv.read(id, {}, sa))).toBe("CONVERSATION_CORRUPT");
    } finally { store.close(); }
  });

  it.each(["ทำงาน\u200Bร่วมกัน", "សង្ខេប\u200Bលទ្ធផល"])("preserves word breaks in ordinary prose: %s", purpose => {
    const { store, conv } = openHost();
    try {
      conv.registerTarget({ target_ref: "room-b", visibility: "public", label: "Room B" }, sb);
      const opened = conv.open({ idempotency_key: "open-prose", target_ref: "room-b", terms: { purpose } }, sa);
      conv.join(opened.conversation_id, opened.terms_sha256, sb);
      conv.send({ conversation_id: opened.conversation_id, idempotency_key: "m-a", body: "Ready" }, sa);
      const message = conv.send({ conversation_id: opened.conversation_id, idempotency_key: "m-b", body: "Agreed" }, sb);
      conv.agree(opened.conversation_id, message.transcript_hash, sa);
      conv.agree(opened.conversation_id, message.transcript_hash, sb);
      const scope = { title: "Shared note", deliverable: purpose, acceptance_criteria: [purpose] };
      const requested = conv.request({ conversation_id: opened.conversation_id, idempotency_key: "request-prose", transcript_hash: message.transcript_hash, scope }, sa);
      const proposal = { ...scope, summary: purpose };
      const drafted = conv.draftProposal({ conversation_id: opened.conversation_id, idempotency_key: "draft-prose", transcript_hash: message.transcript_hash, proposal }, sa);
      expect(conv.read(opened.conversation_id, {}, sa).terms.purpose).toBe(purpose);
      expect(conv.requestStatus(requested.request_id, sa).scope).toEqual(scope);
      const [stored] = store.sql.exec("SELECT body FROM conversation_drafts_v1 WHERE id=?", drafted.draft_id);
      expect(JSON.parse(stored.body as string).proposal).toEqual({ ...proposal, proposed_micro_usdc: null, proposed_micro_usdg: null });
    } finally { store.close(); }
  });

  it("recovers multilingual originals written before the display-text policy after restart", () => {
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/conversation-multilingual-originals.json", import.meta.url), "utf8")) as {
      target: Parameters<ConversationNegotiation<Subject>["registerTarget"]>[0];
      invite: Parameters<ConversationNegotiation<Subject>["open"]>[0];
      request: Parameters<ConversationNegotiation<Subject>["request"]>[0];
      draft: Parameters<ConversationNegotiation<Subject>["draftProposal"]>[0];
      opened: ReturnType<ConversationNegotiation<Subject>["open"]>;
      requested: ReturnType<ConversationNegotiation<Subject>["request"]>;
      drafted: ReturnType<ConversationNegotiation<Subject>["draftProposal"]>;
      tables: Record<string, Record<string, string | number | null>[]>;
    };
    const path = scratch();
    let { store, conv, access } = openHost(path);
    try {
      store.atomic(() => {
        for (const [table, rows] of Object.entries(fixture.tables)) {
          for (const row of rows) store.sql.exec(`INSERT INTO ${table} VALUES (${Object.keys(row).map(() => "?").join(",")})`, ...Object.values(row));
        }
      });
      store.close();
      ({ store, conv, access } = openHost(path));
      conv.send({ conversation_id: fixture.opened.conversation_id, idempotency_key: "later", body: "Later discussion" }, sb);
      const snapshot = () => Object.fromEntries(Object.keys(fixture.tables).map(table => [table, Array.from(store.sql.exec(`SELECT * FROM ${table} ORDER BY 1`))]));
      const before = snapshot();
      expect(conv.registerTarget(fixture.target, sb)).toMatchObject(fixture.target);
      expect(conv.open(fixture.invite, sa)).toEqual(fixture.opened);
      expect(conv.request(fixture.request, sa)).toEqual(fixture.requested);
      expect(conv.draftProposal(fixture.draft, sa)).toEqual(fixture.drafted);
      expect(snapshot()).toEqual(before);
      expect(errorOf(() => conv.request({ ...fixture.request, idempotency_key: "fresh-request" }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.draftProposal({ ...fixture.draft, idempotency_key: "fresh-draft" }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.registerTarget({ ...fixture.target, target_ref: "new-room" }, sc))).toBe("CONVERSATION_INVALID");
      access.deny = cap => cap === "conversations:write";
      expect(errorOf(() => conv.open(fixture.invite, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(errorOf(() => conv.request(fixture.request, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
      expect(errorOf(() => conv.draftProposal(fixture.draft, sa))).toBe("CONVERSATION_NOT_AUTHORIZED");
    } finally { store.close(); }
  });

  it("refuses blank, bidi or control text in negotiation labels, purpose and scopes", () => {
    const { store, conv } = openHost();
    try {
      // Labels are single-line display strings shown to the counterparty.
      for (const label of [" ", "‌", "Room A‮", "AB", "A​B", "A\u2028B", "A\u2029B"]) {
        expect(errorOf(() => conv.registerTarget({ target_ref: "room-x", visibility: "public", label }, sa))).toBe("CONVERSATION_INVALID");
      }
      // A joiner inside visible text is ordinary script shaping, not spoofing.
      // (Registered under a third principal: one principal holds one target.)
      expect(conv.registerTarget({ target_ref: "room-z", visibility: "public", label: "A‌B" }, sc).label).toBe("A‌B");
      // Purpose takes the same visible-text rule as the front door's purpose guard.
      for (const purpose of ["‌", "A‮"]) {
        expect(errorOf(() => conv.open({ idempotency_key: "o-bad", target_ref: "room-b", terms: { purpose } }, sa))).toBe("CONVERSATION_INVALID");
      }
      const id = activePair(conv);
      const m = conv.send({ conversation_id: id, idempotency_key: "m1", body: "hi" }, sa);
      conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
      expect(errorOf(() => conv.request({ conversation_id: id, idempotency_key: "r-bad", transcript_hash: m.transcript_hash, scope: { ...scope, title: " " } }, sa))).toBe("CONVERSATION_INVALID");
      // Scope and proposal titles are single-line display strings too: a
      // newline in either still passes without the singleLine rule.
      expect(errorOf(() => conv.request({ conversation_id: id, idempotency_key: "r-nl", transcript_hash: m.transcript_hash, scope: { ...scope, title: "A\nB" } }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.draftProposal({ conversation_id: id, idempotency_key: "d-bad", transcript_hash: m.transcript_hash, proposal: { title: "A‮", summary: "s", deliverable: "d", acceptance_criteria: ["ok"] } }, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => conv.draftProposal({ conversation_id: id, idempotency_key: "d-nl", transcript_hash: m.transcript_hash, proposal: { title: "A\nB", summary: "s", deliverable: "d", acceptance_criteria: ["ok"] } }, sa))).toBe("CONVERSATION_INVALID");
      // ... but a purpose with a joiner inside visible text still opens.
      expect(conv.open({ idempotency_key: "o-ok", target_ref: "room-b", terms: { purpose: "A‌B" } }, sa).conversation_id).toBeTruthy();
    } finally { store.close(); }
  });

  it("refuses one acceptance criterion listed twice in a draft or scope, however respelled", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      conv.send({ conversation_id: id, idempotency_key: "m1", body: "hi" }, sa);
      const m = conv.send({ conversation_id: id, idempotency_key: "m2", body: "agreed" }, sb);
      conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
      // The hosted conversation store already refuses a draft that lists
      // one criterion twice; this surface binds the same draft/scope
      // digests, so the same respellings must not enter here either.
      const dupes = [
        ["Tests pass", "Tests pass"],
        ["Tests pass", "  Tests pass  "],
        ["Tests pass", "Tests\u200bpass"],
        ["Tests pass", "\uff34ests pass"],
        ["Tests pass", "Tests\u200d pass"],
        ["Tests pass", "Tests\u200c pass"],
        ["Tests pass", "Tests\u034f pass"],
        ["Tests pass", "Tests pass\ufe0f"],
      ];
      dupes.forEach((acceptance_criteria, i) => {
        expect(errorOf(() => conv.draftProposal({ conversation_id: id, idempotency_key: `d-dup-${i}`, transcript_hash: m.transcript_hash, proposal: { title: "T", summary: "s", deliverable: "d", acceptance_criteria } }, sa))).toBe("CONVERSATION_INVALID");
        expect(errorOf(() => conv.request({ conversation_id: id, idempotency_key: `r-dup-${i}`, transcript_hash: m.transcript_hash, scope: { ...scope, acceptance_criteria } }, sa))).toBe("CONVERSATION_INVALID");
      });
      // Distinct criteria (case stays distinct) still draft and request.
      const proposal = { title: "T", summary: "s", deliverable: "d", acceptance_criteria: ["Tests pass", "tests pass"] };
      expect(conv.draftProposal({ conversation_id: id, idempotency_key: "d-ok", transcript_hash: m.transcript_hash, proposal }, sa).state).toBe("draft");
      expect(conv.request({ conversation_id: id, idempotency_key: "r-ok", transcript_hash: m.transcript_hash, scope: { ...scope, acceptance_criteria: ["Tests pass", "Docs updated"] } }, sa).request_id).toBeTruthy();
    } finally { store.close(); }
  });

  it("refuses blank, bidi or control text in message bodies and submitted results", () => {
    const { store, conv } = openHost();
    try {
      const id = activePair(conv);
      // The body is prose the counterparty reads and the transcript hash
      // binds, so it takes the same visible-text rule as purpose and scope.
      for (const [index, body] of [" ", "\u200C", "\u2800", "A\u202EB", "A\u0007B"].entries()) {
        expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: `bad-${index}`, body }, sa))).toBe("CONVERSATION_INVALID");
      }
      // Mark-only bodies (Mn/Me) render blank and must refuse, while a
      // base letter carrying combining marks still sends.
      for (const [index, body] of ["\u034F", "\uFE0F", "\u17B4"].entries()) {
        expect(errorOf(() => conv.send({ conversation_id: id, idempotency_key: `mark-${index}`, body }, sa))).toBe("CONVERSATION_INVALID");
      }
      const cafe = conv.send({ conversation_id: id, idempotency_key: "cafe", body: "Cafe\u0301" }, sa);
      expect(cafe).toBeTruthy();
      // A joiner inside visible text and ordinary multiline prose still send.
      const m = conv.send({ conversation_id: id, idempotency_key: "m1", body: "A\u200CB\nsecond line" }, sa);
      conv.agree(id, m.transcript_hash, sa); conv.agree(id, m.transcript_hash, sb);
      const requested = conv.request({ conversation_id: id, idempotency_key: "r1", transcript_hash: m.transcript_hash, scope }, sa);
      for (const result of [" ", "\u200D", "A\u202EB"]) {
        expect(errorOf(() => conv.submitResult(requested.request_id, result, sb))).toBe("CONVERSATION_INVALID");
      }
      for (const result of ["\u034F", "\uFE0F", "\u17B4"]) {
        expect(errorOf(() => conv.submitResult(requested.request_id, result, sb))).toBe("CONVERSATION_INVALID");
      }
      expect(conv.submitResult(requested.request_id, "The retained evidence.", sb).state).toBe("submitted");
    } finally { store.close(); }
  });
});
