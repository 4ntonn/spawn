import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const principal = {
  owner_id: "owner",
  project_id: "project",
  bot_id: "bot",
  installation_id: "sender",
  grant_id: "sender",
  grant_epoch: 1,
  room_ids: [],
  job_ids: [],
  expires_at_ms: 1900000000000,
  scopes: ["conversations:read", "conversations:write"],
} as ExternalPrincipal;
const actor = { installation_id: "sender", bot_name: "Sender", room_ids: [] };
const reads = new Set(["list", "read"]);

type Fault = "changed-grant" | "revoked";
type Ports = Parameters<typeof routeAgentConversations>[1];

function applyFault(ports: Ports, fault: Fault) {
  ports.authorize = async () => {
    if (fault === "revoked") throw new DomainError("INVALID_TOKEN", 401);
    return { ...principal, grant_epoch: 2 };
  };
}

function harness() {
  const sql = new TestSql();
  let now = 1800000000000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  const ports: Ports = {
    enabled: true,
    store,
    authorize: async () => principal,
    installation: async () => ({
      installation_id: "sender",
      bot_name: "Sender",
    }),
    participant: async (installation_id: string) => ({
      installation_id,
      bot_name: "Peer",
      active: true,
      can_read: true,
      can_write: true,
    }),
    directory: async () => [],
  };
  const snapshot = () =>
    JSON.stringify(
      [
        "agent_conversations",
        "agent_conversation_members",
        "agent_conversation_keys",
        "agent_conversation_events",
      ].map((table) => [...sql.exec(`SELECT * FROM ${table}`)]),
    );
  return { store, ports, snapshot };
}

const req = (path: string, body: unknown) =>
  new Request("https://spawn.test/api/v1/external-work/conversations" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

function seeded() {
  const base = harness();
  const opened = base.store.open(actor, {
    idempotency_key: "seed",
    target: { kind: "backroom", alias: "al1c3" },
  });
  base.store.agree(actor, {
    conversation_id: opened.conversation_id,
    transcript_hash: opened.transcript_hash,
  });
  return { ...base, opened };
}

const cases: {
  mutation: string;
  name: string;
  lookup: "installation" | "directory" | "participant";
  request: (conversationId: string, transcriptHash: string) => Request;
  seed: boolean;
}[] = [
  {
    mutation: "open",
    name: "open a backroom after the directory lookup",
    lookup: "directory",
    seed: false,
    request: () =>
      req("", {
        idempotency_key: "open",
        message: "Hello",
        target: { kind: "backroom", alias: "al1c3" },
      }),
  },
  {
    mutation: "open",
    name: "open an installation after the participant lookup",
    lookup: "participant",
    seed: false,
    request: () =>
      req("", {
        idempotency_key: "open",
        message: "Hello",
        target: { kind: "installation", installation_id: "peer" },
      }),
  },
  {
    mutation: "send",
    name: "send after the installation lookup",
    lookup: "installation",
    seed: true,
    request: (id) =>
      req(`/${id}/messages`, {
        conversation_id: id,
        idempotency_key: "message",
        body: "Hello",
      }),
  },
  {
    mutation: "agree",
    name: "agree after the installation lookup",
    lookup: "installation",
    seed: true,
    request: (id, transcriptHash) =>
      req(`/${id}/agreement`, {
        conversation_id: id,
        transcript_hash: transcriptHash,
      }),
  },
  {
    mutation: "draft",
    name: "draft after the installation lookup",
    lookup: "installation",
    seed: true,
    request: (id, transcriptHash) =>
      req(`/${id}/proposal-draft`, {
        conversation_id: id,
        idempotency_key: "draft",
        transcript_hash: transcriptHash,
        acknowledge_unconfirmed_counterparty: true,
        proposal: {
          title: "Title",
          summary: "Summary",
          deliverable: "Document",
          acceptance_criteria: ["Reviewed"],
        },
      }),
  },
];

describe("conversation mutation authority model", () => {
  it("names every store write the router can reach", () => {
    const source = readFileSync(
      new URL(
        "../src/external-work/agent-conversation-http.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const writes = [
      ...new Set(
        [...source.matchAll(/ports\.store\.([A-Za-z]+)\(/g)].map(
          (match) => match[1],
        ),
      ),
    ].filter((name) => !reads.has(name));
    expect(writes.sort()).toEqual(
      [...new Set(cases.map((item) => item.mutation))].sort(),
    );
  });

  it("persists an authorized open, so a missed write is visible", async () => {
    const f = harness();
    const before = f.snapshot();
    const response = await routeAgentConversations(
      req("", {
        idempotency_key: "open",
        message: "Hello",
        target: { kind: "backroom", alias: "al1c3" },
      }),
      f.ports,
    );
    expect(response?.status).toBe(200);
    expect(f.snapshot()).not.toBe(before);
  });

  for (const item of cases)
    for (const fault of ["changed-grant", "revoked"] as const)
      it(`does not persist ${item.name} when the grant is ${fault}`, async () => {
        const f: ReturnType<typeof harness> & {
          opened?: ReturnType<typeof seeded>["opened"];
        } = item.seed ? seeded() : harness();
        const before = f.snapshot();
        const conversationId = f.opened?.conversation_id ?? "";
        const transcriptHash = f.opened?.transcript_hash ?? "";
        if (item.lookup === "directory") {
          f.ports.directory = async () => {
            applyFault(f.ports, fault);
            return [];
          };
        } else if (item.lookup === "participant") {
          f.ports.participant = async (installation_id) => {
            applyFault(f.ports, fault);
            return {
              installation_id,
              bot_name: "Peer",
              active: true,
              can_read: true,
              can_write: true,
            };
          };
        } else {
          f.ports.installation = async () => {
            applyFault(f.ports, fault);
            return { installation_id: "sender", bot_name: "Sender" };
          };
        }
        await expect(
          routeAgentConversations(
            item.request(conversationId, transcriptHash),
            f.ports,
          ),
        ).rejects.toMatchObject({
          code:
            fault === "revoked"
              ? "INVALID_TOKEN"
              : "CONVERSATION_INSTALLATION_CHANGED",
        });
        expect(f.snapshot()).toBe(before);
      });
});
