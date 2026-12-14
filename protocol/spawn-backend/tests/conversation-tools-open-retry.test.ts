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

const CATALOG_PATH = new URL("../../../agents/mcp-contract/reference-conversation-tools.v1.json", import.meta.url);
const catalog = () => JSON.parse(readFileSync(CATALOG_PATH, "utf8"));

type Subject = Readonly<{ handle: string }>;
const HOST = { project_ref: "conversation-host", room_ref: "host" };
const A: Principal = { project_ref: "project-a", installation_ref: "inst-a" };
const B: Principal = { project_ref: "project-b", installation_ref: "inst-b" };
const subjects = new Map<Subject, Principal>();
const as = (p: Principal): Subject => {
  const s = Object.freeze({ handle: principalKey(p) });
  subjects.set(s, p);
  return s;
};
const sa = as(A);
const sb = as(B);
const access: NegotiationAccess<Subject> = {
  identify: (s) => subjects.get(s) ?? null,
  authorize: () => true,
};

describe("ConversationTools open retry idempotency and terms validation", () => {
  it("returns the remembered original response on idempotent spawn_open_conversation retry after host terms rotation, while still blocking a caller who left", () => {
    const store = new SqliteWorkbenchStore(":memory:", HOST, () => 1_800_000_000_000);
    const conv = new ConversationNegotiation<Subject>(store, access);
    conv.registerTarget({ target_ref: "inst-a", visibility: "public", label: "A" }, sa);
    conv.registerTarget({ target_ref: "inst-b", visibility: "public", label: "B" }, sb);

    const toolsV1 = new ConversationTools<Subject>(conv, catalog(), {
      terms: { purpose: "Host terms v1." },
    });
    const first = toolsV1.call(
      "spawn_open_conversation",
      {
        idempotency_key: "retry-across-terms",
        target: { kind: "installation", installation_id: "inst-b" },
      },
      sa,
    );

    // Host restarts with updated participation terms for new conversations.
    const toolsV2 = new ConversationTools<Subject>(conv, catalog(), {
      terms: { purpose: "Host terms v2." },
    });
    const retried = toolsV2.call(
      "spawn_open_conversation",
      {
        idempotency_key: "retry-across-terms",
        target: { kind: "installation", installation_id: "inst-b" },
      },
      sa,
    );
    expect(retried).toEqual(first);

    // A caller who left must still be denied on replay.
    conv.leave(first.conversation_id, sa);
    expect(() =>
      toolsV2.call(
        "spawn_open_conversation",
        {
          idempotency_key: "retry-across-terms",
          target: { kind: "installation", installation_id: "inst-b" },
        },
        sa,
      ),
    ).toThrow("CONVERSATION_NOT_AUTHORIZED");
  });

  it("rejects blank or control-character terms.purpose at construction instead of failing later on open", () => {
    const store = new SqliteWorkbenchStore(":memory:", HOST, () => 1_800_000_000_000);
    const conv = new ConversationNegotiation<Subject>(store, access);
    for (const badPurpose of [
      "   ",
      "\t\n",
      "Bad\u0000purpose",
      "Bad\u0007bell",
      "\u200b",
      "\u2060",
      "Valid \u202e spoofed",
      "Valid \u0085 c1",
      // Blank fillers and lone combining marks are outside Cf, so the
      // constructor format/control check cannot see them; a purpose
      // of them renders as nothing and the negotiation visible-text
      // rule refuses it on open, so construction must refuse it too.
      "\u2800",
      "\u3164\u115f",
      " \u2800 ",
      "\u0301",
      "\u20e3",
    ]) {
      expect(
        () =>
          new ConversationTools<Subject>(conv, catalog(), {
            terms: { purpose: badPurpose },
          }),
      ).toThrow("CONVERSATION_INVALID");
    }
  });
});
