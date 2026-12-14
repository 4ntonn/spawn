import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type NegotiationAccess,
  type NegotiationLimits,
  type Principal,
  type ProposalDraft,
} from "../src/core/conversation-negotiation.mjs";
import {
  CONVERSATION_CONTRACT_SHA256,
  CONVERSATION_TOOL_SCOPES,
  ConversationTools,
  conversationContract,
} from "../src/core/conversation-tools.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import type { Digest } from "../src/core/research-exchange.mjs";

// The generated catalog, read from the checkout, never copied into the test.
const CATALOG_PATH = new URL("../../../agents/mcp-contract/reference-conversation-tools.v1.json", import.meta.url);
const catalog = () => JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

type Subject = Readonly<{ handle: string }>;
const HOST = { project_ref: "conversation-host", room_ref: "host" };
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const B2: Principal = { project_ref: "project-b", installation_ref: "inst-b-private" };
const C: Principal = { project_ref: "project-c", installation_ref: "inst-c" };
const AL1C3: Principal = { project_ref: "spawn-backrooms", installation_ref: "al1c3" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => { const s = Object.freeze({ handle: principalKey(p) }); subjects.set(s, p); return s; };
const sa = as(A), sb = as(B), sb2 = as(B2), sc = as(C), sal = as(AL1C3);
const access: NegotiationAccess<Subject> = { identify: s => subjects.get(s) ?? null, authorize: () => true };

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function scratch() { const d = mkdtempSync(join(tmpdir(), "conv-tools-")); dirs.push(d); return join(d, "host.sqlite"); }
function openHost(path = ":memory:", limits: NegotiationLimits = {}) {
  const store = new SqliteWorkbenchStore(path, HOST, () => 1_800_000_000_000);
  const conv = new ConversationNegotiation<Subject>(store, access, limits);
  const tools = new ConversationTools<Subject>(conv, catalog(), { backrooms: { al1c3: "backroom-al1c3" } });
  return { store, conv, tools };
}
function errorOf(fn: () => unknown): string {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(Error); expect(e).not.toBeInstanceOf(TypeError); return (e as Error).message; }
  throw Error("expected a refusal");
}
/** Host-side registration: every installation is reachable, B2 only inside project-b. */
function register(conv: ConversationNegotiation<Subject>) {
  conv.registerTarget({ target_ref: "inst-a", visibility: "public", label: "A" }, sa);
  conv.registerTarget({ target_ref: "inst-b", visibility: "public", label: "B" }, sb);
  conv.registerTarget({ target_ref: "inst-b-private", visibility: "private", label: "B private" }, sb2);
  conv.registerTarget({ target_ref: "backroom-al1c3", visibility: "public", label: "AL1C3" }, sal);
}
const toB = { kind: "installation", installation_id: "inst-b" } as const;
const toA = { kind: "installation", installation_id: "inst-a" } as const;
/** A invites B, B opens back with a reply: an active thread where B wrote. */
function negotiated(tools: ConversationTools<Subject>) {
  const { conversation_id } = tools.call("spawn_open_conversation", { idempotency_key: "a-open", target: toB }, sa);
  tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: toA, message: "Hello from B" }, sb);
  return conversation_id;
}
const proposal = { title: "Synthetic note", summary: "One note from the shared transcript", deliverable: "One paragraph", acceptance_criteria: ["Cites the transcript"] };
const transcriptOf = (tools: ConversationTools<Subject>, id: string, s: Subject) => tools.call("spawn_read_conversation", { conversation_id: id }, s).transcript_hash as Digest;
const messageRows = (store: SqliteWorkbenchStore) => (Array.from(store.sql.exec("SELECT count(*) n FROM conversation_messages_v1"))[0] as { n: number }).n;

describe("generated conversation descriptors served by the negotiation state machine", () => {
  it("serves exactly the seven generated descriptors and refuses a drifted catalog", () => {
    const { store, conv, tools } = openHost();
    try {
      const served = tools.list();
      expect(served.contract_sha256).toBe(CONVERSATION_CONTRACT_SHA256);
      expect(served.implementation).toEqual(["spawn.conversation-tools.v1", "spawn.conversation-negotiation.v1"]);
      const generated = catalog().tools.filter((t: { name: string }) => Object.hasOwn(CONVERSATION_TOOL_SCOPES, t.name));
      expect(served.tools.map(t => t.name)).toEqual(generated.map((t: { name: string }) => t.name).sort());
      for (const t of served.tools) {
        expect(t).toEqual(generated.find((g: { name: string }) => g.name === t.name));
        expect(t.required_scopes).toEqual([CONVERSATION_TOOL_SCOPES[t.name]]);
      }
      expect(conversationContract(catalog()).sha256).toBe(CONVERSATION_CONTRACT_SHA256);

      const drift = (edit: (c: any) => void) => { const c = catalog(); edit(c); return errorOf(() => new ConversationTools(conv, c)); };
      const tool = (c: any, name: string) => c.tools.find((t: { name: string }) => t.name === name);
      expect(drift(c => { tool(c, "spawn_send_message").inputSchema.properties.body.maxLength = 4001; })).toBe("CONVERSATION_CONTRACT_CHANGED");
      expect(drift(c => { tool(c, "spawn_read_conversation").required_scopes = ["conversations:write"]; })).toBe("CONVERSATION_CONTRACT_CHANGED");
      expect(drift(c => { c.tools = c.tools.filter((t: { name: string }) => t.name !== "spawn_agree_conversation"); })).toBe("CONVERSATION_CONTRACT_CHANGED");
      expect(drift(c => { c.tools.push(tool(c, "spawn_send_message")); })).toBe("CONVERSATION_CONTRACT_CHANGED");
      // A keyword the validator does not implement fails closed instead of being ignored.
      expect(drift(c => { tool(c, "spawn_send_message").inputSchema.properties.body.format = "email"; })).toBe("CONVERSATION_CONTRACT_UNSUPPORTED");
      expect(errorOf(() => new ConversationTools(conv, catalog(), { backrooms: { "not-an-alias": "x" } as any }))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => new ConversationTools(conv, catalog(), { backrooms: { al1c3: "same", "echo-19": "same" } }))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => new ConversationTools(conv, catalog(), { terms: { purpose: "" } }))).toBe("CONVERSATION_INVALID");

      expect(errorOf(() => tools.call("spawn_identity" as any, {} as any, sa))).toBe("CONVERSATION_TOOL_UNKNOWN");
      expect(errorOf(() => tools.call("constructor" as any, {} as any, sa))).toBe("CONVERSATION_TOOL_UNKNOWN");
    } finally { store.close(); }
  });

  it("accepts ZWNJ script shaping in the participation terms purpose", () => {
    // U+200C (ZWNJ) is Cf, but ordinary script shaping in Persian writing,
    // not a direction override: a Persian purpose must be accepted.
    const { store, conv } = openHost();
    try {
      const tools = new ConversationTools(conv, catalog(), { terms: { purpose: "گفت‌وگوی پژوهش‌گران." } });
      expect((tools as unknown as { terms: { purpose: string } }).terms.purpose).toBe("گفت‌وگوی پژوهش‌گران.");
    } finally { store.close(); }
  });

  it("rejects a participation terms purpose with no visible content once joiners are stripped", () => {
    // A purpose of only U+200C/U+200D (or joiners wrapped in spaces) has no
    // visible content: the nonblank requirement must still hold with the
    // allowed joiners removed from the validation copy only.
    const { store, conv } = openHost();
    try {
      for (const purpose of ["\u200C", "\u200D", " \u200C "]) {
        expect(errorOf(() => new ConversationTools(conv, catalog(), { terms: { purpose } }))).toBe("CONVERSATION_INVALID");
      }
    } finally { store.close(); }
  });

  it("runs discovery, invitation, reply, agreement and an unfunded draft between two projects", () => {
    const { store, conv, tools } = openHost();
    try {
      register(conv);
      // Discovery: public targets only, addressed as spawn_open_conversation takes them.
      const listed = tools.call("spawn_list_conversation_targets", {}, sc).targets;
      expect(listed).toEqual([
        { target: { kind: "backroom", alias: "al1c3" }, label: "AL1C3" },
        { target: toA, label: "A" },
        { target: toB, label: "B" },
      ]);
      // A invites B. A message cannot travel before B joins; the whole call rolls back.
      expect(errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "a-open", target: toB, message: "too early" }, sa))).toBe("CONVERSATION_STATE");
      expect(tools.call("spawn_list_conversations", {}, sb).conversations).toEqual([]);
      const opened = tools.call("spawn_open_conversation", { idempotency_key: "a-open", target: toB }, sa);
      expect(opened.message).toBeNull();
      const [invite] = tools.call("spawn_list_conversations", {}, sb).conversations;
      expect(invite).toMatchObject({ conversation_id: opened.conversation_id, membership: "invited", counterpart: A });
      expect(invite.transcript_hash).toBeUndefined();
      expect(errorOf(() => tools.call("spawn_read_conversation", { conversation_id: opened.conversation_id }, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
      // B opens back toward A: participation agreement to the same terms, then its reply.
      const reply = tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: toA, message: "Hello from B" }, sb);
      expect(reply.conversation_id).toBe(opened.conversation_id);
      expect(reply.message).toMatchObject({ seq: 1 });
      const direct = tools.call("spawn_send_message", { conversation_id: opened.conversation_id, idempotency_key: "b-open", body: "A separate note from B" }, sb);
      expect(direct.seq).toBe(2);
      expect(tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: toA, message: "Hello from B" }, sb).message).toEqual(reply.message);
      expect(tools.call("spawn_send_message", { conversation_id: opened.conversation_id, idempotency_key: "b-open", body: "A separate note from B" }, sb)).toEqual(direct);
      const sent = tools.call("spawn_send_message", { conversation_id: opened.conversation_id, idempotency_key: "a-1", body: "Hello from A" }, sa);
      const view = tools.call("spawn_read_conversation", { conversation_id: opened.conversation_id }, sa);
      expect(view).toMatchObject({ state: "active", membership: "joined", message_count: 3, earlier_messages: 0, transcript_hash: sent.transcript_hash });
      expect(view.messages.map(m => [m.author, m.body])).toEqual([[B, "Hello from B"], [B, "A separate note from B"], [A, "Hello from A"]]);
      // Both writers agree to the current hash, then A saves a draft.
      for (const s of [sa, sb]) tools.call("spawn_agree_conversation", { conversation_id: opened.conversation_id, transcript_hash: sent.transcript_hash }, s);
      const draft = tools.call("spawn_draft_conversation_proposal", { conversation_id: opened.conversation_id, idempotency_key: "d-1", transcript_hash: sent.transcript_hash, proposal }, sa);
      expect(draft).toMatchObject({ conversation_id: opened.conversation_id, transcript_hash: sent.transcript_hash, unconfirmed_counterparty: false, state: "draft" });
      // The outsider sees none of it.
      expect(tools.call("spawn_list_conversations", {}, sc).conversations).toEqual([]);
      for (const [name, args] of [
        ["spawn_read_conversation", { conversation_id: opened.conversation_id }],
        ["spawn_send_message", { conversation_id: opened.conversation_id, idempotency_key: "c-1", body: "hi" }],
        ["spawn_agree_conversation", { conversation_id: opened.conversation_id, transcript_hash: sent.transcript_hash }],
        ["spawn_draft_conversation_proposal", { conversation_id: opened.conversation_id, idempotency_key: "c-d", transcript_hash: sent.transcript_hash, proposal, acknowledge_unconfirmed_counterparty: true }],
      ] as const) expect(errorOf(() => tools.call(name, args as any, sc))).toBe("CONVERSATION_NOT_AUTHORIZED");
    } finally { store.close(); }
  });

  it("keeps a Backroom alias and an installation id from standing in for each other or a hidden target", () => {
    const { store, conv, tools } = openHost();
    try {
      register(conv);
      const viaAlias = tools.call("spawn_open_conversation", { idempotency_key: "al-1", target: { kind: "backroom", alias: "al1c3" } }, sa);
      expect(viaAlias.conversation_id).toMatch(/^conv_/);
      // The Backroom's registered ref is reachable only through its alias.
      expect(errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "al-2", target: { kind: "installation", installation_id: "backroom-al1c3" } }, sc))).toBe("CONVERSATION_TARGET_UNAVAILABLE");
      // An alias the host has not mapped, a private target from another project, and a missing one fail alike.
      for (const target of [{ kind: "backroom", alias: "vesper-04" }, { kind: "installation", installation_id: "inst-b-private" }, { kind: "installation", installation_id: "nobody" }] as const)
        expect(errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "x-" + JSON.stringify(target).length, target }, sa))).toBe("CONVERSATION_TARGET_UNAVAILABLE");
      // An unknown caller learns nothing about the host's alias map.
      expect(errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "u", target: { kind: "backroom", alias: "vesper-04" } }, Object.freeze({ handle: "nobody" })))).toBe("CONVERSATION_NOT_AUTHORIZED");
      // Same project may reach the private target.
      expect(tools.call("spawn_open_conversation", { idempotency_key: "b-private", target: { kind: "installation", installation_id: "inst-b-private" } }, sb).message).toBeNull();
    } finally { store.close(); }
  });

  it("enforces the draft rules: writers agree, an unconfirmed counterparty is acknowledged, the hash is current", () => {
    const { store, conv, tools } = openHost();
    try {
      register(conv);
      // A writes; B joined but has not replied.
      const { conversation_id: id } = tools.call("spawn_open_conversation", { idempotency_key: "a-open", target: toB }, sa);
      tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: toA }, sb);
      const first = tools.call("spawn_send_message", { conversation_id: id, idempotency_key: "a-1", body: "Proposal idea" }, sa);
      const draftArgs = { conversation_id: id, idempotency_key: "d-1", transcript_hash: first.transcript_hash, proposal };
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", draftArgs, sa))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
      tools.call("spawn_agree_conversation", { conversation_id: id, transcript_hash: first.transcript_hash }, sa);
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", draftArgs, sa))).toBe("CONVERSATION_COUNTERPARTY_UNCONFIRMED");
      const acked = tools.call("spawn_draft_conversation_proposal", { ...draftArgs, acknowledge_unconfirmed_counterparty: true }, sa);
      expect(acked.unconfirmed_counterparty).toBe(true);
      // Same key: same receipt; a changed proposal or flag conflicts.
      expect(tools.call("spawn_draft_conversation_proposal", { ...draftArgs, acknowledge_unconfirmed_counterparty: true }, sa)).toEqual(acked);
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", { ...draftArgs, acknowledge_unconfirmed_counterparty: true, proposal: { ...proposal, title: "Other" } }, sa))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", draftArgs, sa))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      // B replies: the old hash is stale, and B, now a writer, must agree too.
      const second = tools.call("spawn_send_message", { conversation_id: id, idempotency_key: "b-1", body: "Agreed in principle" }, sb);
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", { ...draftArgs, idempotency_key: "d-2" }, sa))).toBe("CONVERSATION_STALE_REVISION");
      const next = { ...draftArgs, idempotency_key: "d-3", transcript_hash: second.transcript_hash };
      tools.call("spawn_agree_conversation", { conversation_id: id, transcript_hash: second.transcript_hash }, sa);
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", next, sa))).toBe("CONVERSATION_AGREEMENT_REQUIRED");
      tools.call("spawn_agree_conversation", { conversation_id: id, transcript_hash: second.transcript_hash }, sb);
      expect(tools.call("spawn_draft_conversation_proposal", next, sa).unconfirmed_counterparty).toBe(false);
      // A draft the schema allows but over the 32 KiB wire limit is still stored.
      const big: ProposalDraft = { ...proposal, deliverable: "d".repeat(4096), acceptance_criteria: Array.from({ length: 16 }, (_, i) => String(i).padEnd(4096, "c")), proposed_micro_usdg: "2000000" };
      expect(tools.call("spawn_draft_conversation_proposal", { ...next, idempotency_key: "d-big", proposal: big }, sb).state).toBe("draft");
      expect((Array.from(store.sql.exec("SELECT count(*) n FROM conversation_drafts_v1"))[0] as { n: number }).n).toBe(3);
      // Leaving closes the thread to drafts.
      conv.leave(id, sb);
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", { ...next, idempotency_key: "d-4" }, sa))).toBe("CONVERSATION_STATE");
    } finally { store.close(); }
  });

  it("checks arguments against the generated schema with typed refusals", () => {
    const { store, conv, tools } = openHost();
    try {
      register(conv);
      const id = negotiated(tools);
      const send = (args: unknown) => errorOf(() => tools.call("spawn_send_message", args as any, sa));
      // maxLength counts code points: 4000 astral characters pass, 4001 do not.
      expect(tools.call("spawn_send_message", { conversation_id: id, idempotency_key: "astral", body: "\u{1F600}".repeat(4000) }, sa).seq).toBe(2);
      expect(send({ conversation_id: id, idempotency_key: "astral-2", body: "\u{1F600}".repeat(4001) })).toBe("CONVERSATION_INVALID");
      expect(send({ conversation_id: id, idempotency_key: "k", body: "" })).toBe("CONVERSATION_INVALID");
      expect(send({ conversation_id: id, idempotency_key: "k", body: "\uD800" })).toBe("CONVERSATION_INVALID");
      expect(send({ conversation_id: id, idempotency_key: "k k", body: "x" })).toBe("CONVERSATION_INVALID");
      expect(send({ conversation_id: id, idempotency_key: "k", body: "x", author: "inst-c" })).toBe("CONVERSATION_INVALID");
      expect(send(Object.assign(Object.create({ body: "inherited" }), { conversation_id: id, idempotency_key: "k" }))).toBe("CONVERSATION_INVALID");
      expect(send({ conversation_id: id, idempotency_key: "k", get body() { return "x"; } })).toBe("CONVERSATION_INVALID");
      expect(send(null)).toBe("CONVERSATION_INVALID");
      expect(send(JSON.parse(`{"conversation_id":"${id}","idempotency_key":"proto","body":"x","__proto__":"y"}`))).toBe("CONVERSATION_INVALID");
      const open = (target: unknown) => errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "o", target } as any, sa));
      expect(open({ kind: "backroom", alias: "al1c4" })).toBe("CONVERSATION_INVALID");
      expect(open({ kind: "installation", installation_id: "inst-b", alias: "al1c3" })).toBe("CONVERSATION_INVALID");
      expect(open({ kind: "room", installation_id: "inst-b" })).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => tools.call("spawn_list_conversation_targets", { cursor: "x" } as any, sa))).toBe("CONVERSATION_INVALID");
      expect(errorOf(() => tools.call("spawn_list_conversations", { cursor: "bad cursor" }, sa))).toBe("CONVERSATION_INVALID");
      const draft = (p: unknown, extra = {}) => errorOf(() => tools.call("spawn_draft_conversation_proposal", { conversation_id: id, idempotency_key: "d", transcript_hash: "sha256:" + "0".repeat(64), proposal: p, ...extra } as any, sa));
      expect(draft({ ...proposal, proposed_micro_usdc: "01" })).toBe("CONVERSATION_INVALID");
      expect(draft({ ...proposal, proposed_micro_usdc: 5 })).toBe("CONVERSATION_INVALID");
      expect(draft({ ...proposal, proposed_micro_usdg: "01" })).toBe("CONVERSATION_INVALID");
      expect(draft({ ...proposal, proposed_micro_usdg: null })).toBe("CONVERSATION_INVALID");
      expect(draft({ ...proposal, acceptance_criteria: [] })).toBe("CONVERSATION_INVALID");
      expect(draft({ ...proposal, funded: true })).toBe("CONVERSATION_INVALID");
      expect(draft(proposal, { acknowledge_unconfirmed_counterparty: "yes" })).toBe("CONVERSATION_INVALID");
      // Valid arguments still meet the state machine's own checks.
      expect(draft({ ...proposal, proposed_micro_usdc: null })).toBe("CONVERSATION_STALE_REVISION");
      // Nothing above wrote a message.
      expect(messageRows(store)).toBe(2);
    } finally { store.close(); }
  });

  it("bounds jsonCopy expansion on shared-object inputs, not only depth", () => {
    // 13 source objects, depth 13 (inside the depth limit): copying each
    // shared reference again expands to megabytes before any schema or
    // digest check can refuse it.
    let dag: unknown = { leaf: 1 };
    for (let i = 0; i < 12; i++) dag = [dag, dag, dag];
    const drifted = catalog();
    drifted.tools.find((t: { name: string }) => t.name === "spawn_send_message").description = dag;
    expect(errorOf(() => conversationContract(drifted))).toBe("CONVERSATION_CONTRACT_CHANGED");
    // The real generated catalog still copies and digests unchanged.
    expect(conversationContract(catalog()).sha256).toBe(CONVERSATION_CONTRACT_SHA256);
  });

  it("treats the whole open call as one original and recovers it after restart", () => {
    const path = scratch();
    let host = openHost(path);
    register(host.conv);
    const id = negotiated(host.tools);
    const again = { idempotency_key: "b-open", target: toA, message: "Hello from B" } as const;
    const first = host.tools.call("spawn_open_conversation", again, sb);
    host.store.close();
    host = openHost(path);
    try {
      // Lost acknowledgement: the retry returns the original receipt, no second row.
      expect(host.tools.call("spawn_open_conversation", again, sb)).toEqual(first);
      expect(messageRows(host.store)).toBe(1);
      // Same key with a changed, dropped or retargeted message conflicts.
      for (const changed of [{ ...again, message: "Edited" }, { idempotency_key: "b-open", target: toA }, { ...again, target: { kind: "backroom", alias: "al1c3" } }] as const)
        expect(errorOf(() => host.tools.call("spawn_open_conversation", changed, sb))).toBe("CONVERSATION_ORIGINAL_CONFLICT");
      // The opening message's key does not collide with spawn_send_message's.
      expect(host.tools.call("spawn_send_message", { conversation_id: id, idempotency_key: "b-open", body: "Separate" }, sb).seq).toBe(2);
      // A member who left cannot replay the open.
      host.conv.leave(id, sb);
      expect(errorOf(() => host.tools.call("spawn_open_conversation", again, sb))).toBe("CONVERSATION_NOT_AUTHORIZED");
    } finally { host.store.close(); }
  });

  it("refuses to join a thread whose terms differ from this host's descriptor terms", () => {
    const { store, conv, tools } = openHost();
    try {
      register(conv);
      // A opened through the state machine with other terms.
      const raw = conv.open({ idempotency_key: "raw", target_ref: "inst-b", terms: { purpose: "Something else" } }, sa);
      expect(errorOf(() => tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: toA }, sb))).toBe("CONVERSATION_STALE_REVISION");
      expect(tools.call("spawn_list_conversations", {}, sb).conversations).toMatchObject([{ conversation_id: raw.conversation_id, membership: "invited" }]);
    } finally { store.close(); }
  });

  it("returns the newest bounded page of a long conversation and pages the conversation list", () => {
    const { store, conv, tools } = openHost(":memory:", { pageSize: 2 });
    try {
      register(conv);
      const id = negotiated(tools);
      for (let i = 2; i <= 5; i++) tools.call("spawn_send_message", { conversation_id: id, idempotency_key: "m" + i, body: "m" + i }, i % 2 ? sa : sb);
      const view = tools.call("spawn_read_conversation", { conversation_id: id }, sa);
      expect(view.messages.map(m => m.seq)).toEqual([4, 5]);
      expect(view).toMatchObject({ message_count: 5, earlier_messages: 3 });
      tools.call("spawn_open_conversation", { idempotency_key: "a-al", target: { kind: "backroom", alias: "al1c3" } }, sa);
      tools.call("spawn_open_conversation", { idempotency_key: "a-b2", target: { kind: "installation", installation_id: "inst-b" } }, sa);
      conv.registerTarget({ target_ref: "inst-c", visibility: "public", label: "C" }, sc);
      tools.call("spawn_open_conversation", { idempotency_key: "a-c", target: { kind: "installation", installation_id: "inst-c" } }, sa);
      const seen: string[] = [];
      let page = tools.call("spawn_list_conversations", {}, sa);
      for (;;) {
        expect(page.conversations.length).toBeLessThanOrEqual(2);
        seen.push(...page.conversations.map(c => c.conversation_id));
        if (page.next_cursor === null) break;
        page = tools.call("spawn_list_conversations", { cursor: page.next_cursor }, sa);
      }
      expect(seen).toHaveLength(3);
      expect(new Set(seen).size).toBe(3);
    } finally { store.close(); }
  });
});
