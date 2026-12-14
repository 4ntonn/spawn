import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ConversationNegotiation,
  principalKey,
  type NegotiationAccess,
  type Principal,
} from "../src/core/conversation-negotiation.mjs";
import { ConversationTools } from "../src/core/conversation-tools.mjs";
import { SqliteWorkbenchStore } from "../src/core/offline-workbench.mjs";
import type { Digest } from "../src/core/research-exchange.mjs";
import { conversationDraftSchema } from "../src/external-work/agent-conversations";

// spawn_draft_conversation_proposal records one price: the hosted store refines
// its draft schema to one currency, and the local state machine must agree.
type Subject = Readonly<{ handle: string }>;
const catalog = () =>
  JSON.parse(readFileSync(new URL("../../../agents/mcp-contract/reference-conversation-tools.v1.json", import.meta.url), "utf8"));
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => { const s = Object.freeze({ handle: principalKey(p) }); subjects.set(s, p); return s; };
const sa = as(A), sb = as(B);
const access: NegotiationAccess<Subject> = { identify: s => subjects.get(s) ?? null, authorize: () => true };
const proposal = { title: "Synthetic note", summary: "One note", deliverable: "One paragraph", acceptance_criteria: ["Cites the transcript"] };
const both = { ...proposal, proposed_micro_usdc: "25000000", proposed_micro_usdg: "25000000" };

function host() {
  const store = new SqliteWorkbenchStore(":memory:", { project_ref: "conversation-host", room_ref: "host" }, () => 1_800_000_000_000);
  const conv = new ConversationNegotiation<Subject>(store, access);
  const tools = new ConversationTools<Subject>(conv, catalog(), {});
  conv.registerTarget({ target_ref: "inst-a", visibility: "public", label: "A" }, sa);
  conv.registerTarget({ target_ref: "inst-b", visibility: "public", label: "B" }, sb);
  const { conversation_id } = tools.call("spawn_open_conversation", { idempotency_key: "a-open", target: { kind: "installation", installation_id: "inst-b" } }, sa);
  const reply = tools.call("spawn_open_conversation", { idempotency_key: "b-open", target: { kind: "installation", installation_id: "inst-a" }, message: "Hello" }, sb);
  const transcript_hash = tools.call("spawn_read_conversation", { conversation_id }, sa).transcript_hash as Digest;
  tools.call("spawn_agree_conversation", { conversation_id, transcript_hash }, sa);
  tools.call("spawn_agree_conversation", { conversation_id, transcript_hash }, sb);
  expect(reply).toBeTruthy();
  return { store, conv, tools, args: { conversation_id, transcript_hash } };
}
function errorOf(fn: () => unknown): string {
  try { fn(); } catch (e) { expect(e).toBeInstanceOf(Error); expect(e).not.toBeInstanceOf(TypeError); return (e as Error).message; }
  throw Error("expected a refusal");
}
const drafts = (store: SqliteWorkbenchStore) =>
  (Array.from(store.sql.exec("SELECT count(*) n FROM conversation_drafts_v1"))[0] as { n: number }).n;

describe("conversation draft price currency", () => {
  it("the hosted draft schema refuses a draft priced in both currencies", () => {
    const base = { conversation_id: "c", idempotency_key: "d", transcript_hash: "sha256:" + "0".repeat(64) };
    expect(conversationDraftSchema.safeParse({ ...base, proposal: both }).success).toBe(false);
    expect(conversationDraftSchema.safeParse({ ...base, proposal: { ...proposal, proposed_micro_usdc: "25000000" } }).success).toBe(true);
  });

  it("the generated tool refuses the same draft with CONVERSATION_INVALID and stores nothing", () => {
    const { store, tools, args } = host();
    try {
      expect(errorOf(() => tools.call("spawn_draft_conversation_proposal", { ...args, idempotency_key: "both", proposal: both }, sa))).toBe("CONVERSATION_INVALID");
      expect(drafts(store)).toBe(0);
    } finally { store.close(); }
  });

  it("the state machine refuses it directly", () => {
    const { store, conv, args } = host();
    try {
      expect(errorOf(() => conv.draftProposal({ ...args, idempotency_key: "both", proposal: both }, sa))).toBe("CONVERSATION_INVALID");
      expect(drafts(store)).toBe(0);
    } finally { store.close(); }
  });

  it("still stores a draft with one price, or with a null USDC price and a USDG price", () => {
    const { store, tools, args } = host();
    try {
      for (const [key, p] of [
        ["usdc", { ...proposal, proposed_micro_usdc: "25000000" }],
        ["usdg", { ...proposal, proposed_micro_usdg: "25000000" }],
        ["null-usdc-usdg", { ...proposal, proposed_micro_usdc: null, proposed_micro_usdg: "25000000" }],
        ["none", proposal],
      ] as const)
        expect(tools.call("spawn_draft_conversation_proposal", { ...args, idempotency_key: key, proposal: p }, sa).state).toBe("draft");
      expect(drafts(store)).toBe(4);
    } finally { store.close(); }
  });
});
