import { describe, expect, it } from "vitest";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { DomainError, hash } from "../src/common";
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
function fixture() {
  const sql = new TestSql();
  let now = 1800000000000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  let revoked = false;
  const ports = {
    enabled: true,
    store,
    authorize: async () => {
      if (revoked) throw new DomainError("INVALID_TOKEN", 401);
      return principal;
    },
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
      ].map((t) => [...sql.exec(`SELECT * FROM ${t}`)]),
    );
  return {
    sql,
    store,
    ports,
    snapshot,
    revoke: () => {
      revoked = true;
    },
  };
}
const req = (path: string, body: unknown) =>
  new Request("https://spawn.test/api/v1/external-work/conversations" + path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
describe("conversation HTTP mutation authority", () => {
  for (const target of ["directory", "participant"] as const)
    it(`rechecks authority after ${target} lookup before persisting open`, async () => {
      const f = fixture();
      const before = f.snapshot();
      if (target === "directory")
        f.ports.directory = async () => {
          await Promise.resolve();
          f.revoke();
          return [];
        };
      else
        f.ports.participant = async (id) => {
          await Promise.resolve();
          f.revoke();
          return {
            installation_id: id,
            bot_name: "Peer",
            active: true,
            can_read: true,
            can_write: true,
          };
        };
      const body = {
        idempotency_key: "open",
        message: "Hello",
        target:
          target === "directory"
            ? { kind: "backroom", alias: "al1c3" }
            : { kind: "installation", installation_id: "peer" },
      };
      await expect(
        routeAgentConversations(req("", body), f.ports),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
      expect(f.snapshot()).toBe(before);
    });
  for (const action of ["messages", "agreement", "proposal-draft"])
    it(`rechecks authority after installation lookup before ${action}`, async () => {
      const f = fixture();
      const opened = f.store.open(actor, {
        idempotency_key: "seed",
        target: { kind: "backroom", alias: "al1c3" },
      });
      f.store.agree(actor, {
        conversation_id: opened.conversation_id,
        transcript_hash: opened.transcript_hash,
      });
      const common = { conversation_id: opened.conversation_id };
      const body =
        action === "messages"
          ? { ...common, idempotency_key: "message", body: "Hello" }
          : action === "agreement"
            ? { ...common, transcript_hash: opened.transcript_hash }
            : {
                ...common,
                idempotency_key: "draft",
                transcript_hash: opened.transcript_hash,
                acknowledge_unconfirmed_counterparty: true,
                proposal: {
                  title: "Title",
                  summary: "Summary",
                  deliverable: "Document",
                  acceptance_criteria: ["Reviewed"],
                },
              };
      const before = f.snapshot();
      f.ports.installation = async () => {
        await Promise.resolve();
        f.revoke();
        return { installation_id: "sender", bot_name: "Sender" };
      };
      await expect(
        routeAgentConversations(
          req("/" + opened.conversation_id + "/" + action, body),
          f.ports,
        ),
      ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
      expect(f.snapshot()).toBe(before);
    });
  it("rechecks authority after installation lookup before listing", async () => {
    const f = fixture();
    f.store.open(actor, {
      idempotency_key: "seed",
      target: { kind: "backroom", alias: "al1c3" },
    });
    f.ports.installation = async () => {
      await Promise.resolve();
      f.revoke();
      return { installation_id: "sender", bot_name: "Sender" };
    };
    await expect(
      routeAgentConversations(
        new Request("https://spawn.test/api/v1/external-work/conversations"),
        f.ports,
      ),
    ).rejects.toMatchObject({ code: "INVALID_TOKEN" });
  });
  it("rejects a changed authority snapshot before persisting open", async () => {
    const f = fixture();
    const before = f.snapshot();
    f.ports.directory = async () => {
      f.ports.authorize = async () => ({ ...principal, grant_epoch: 2 });
      return [];
    };
    await expect(
      routeAgentConversations(
        req("", {
          idempotency_key: "open",
          target: { kind: "backroom", alias: "al1c3" },
        }),
        f.ports,
      ),
    ).rejects.toMatchObject({ code: "CONVERSATION_INSTALLATION_CHANGED" });
    expect(f.snapshot()).toBe(before);
  });
  it("reports a corrupt stored conversation as CONVERSATION_CORRUPT", () => {
    const f = fixture();
    const opened = f.store.open(actor, {
      idempotency_key: "seed",
      target: { kind: "backroom", alias: "al1c3" },
    });
    f.sql.db
      .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
      .run("{broken", opened.conversation_id);
    expect(() => f.store.read(actor, opened.conversation_id)).toThrow(
      expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
    );
    expect(() => f.store.list(actor)).toThrow(
      expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
    );
  });
  it("reports a valid-JSON wrong-shape stored conversation as CONVERSATION_CORRUPT", () => {
    const f = fixture();
    const opened = f.store.open(actor, {
      idempotency_key: "seed",
      target: { kind: "backroom", alias: "al1c3" },
    });
    for (const body of ["null", '"x"', "42", "true", "[]"]) {
      f.sql.db
        .prepare("UPDATE agent_conversations SET body=? WHERE id=?")
        .run(body, opened.conversation_id);
      expect(() => f.store.read(actor, opened.conversation_id)).toThrow(
        expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
      );
      expect(() => f.store.list(actor)).toThrow(
        expect.objectContaining({ code: "CONVERSATION_CORRUPT", status: 500 }),
      );
    }
  });


  it("persists an authorized open and preserves idempotency", async () => {
    const f = fixture(),
      body = {
        idempotency_key: "open",
        target: { kind: "backroom", alias: "al1c3" },
        message: "Hello",
      };
    const first = await routeAgentConversations(req("", body), f.ports);
    const before = f.snapshot();
    const second = await routeAgentConversations(req("", body), f.ports);
    expect(first?.status).toBe(200);
    expect(second?.status).toBe(200);
    expect(f.snapshot()).toBe(before);
  });

  it("maps malformed conversation inputs to DomainError 422", async () => {
    const f = fixture();
    await expect(
      routeAgentConversations(
        new Request("https://spawn.test/api/v1/external-work/conversations?cursor=bad!cursor"),
        f.ports,
      ),
    ).rejects.toMatchObject({ code: "INVALID_EXTERNAL_REQUEST", status: 422 });
    await expect(
      routeAgentConversations(req("", {}), f.ports),
    ).rejects.toMatchObject({ code: "INVALID_EXTERNAL_REQUEST", status: 422 });
  });

  it("rejects duplicate parameters even when the conversation cursor is valid", async () => {
    const f = fixture();
    const opened = f.store.open(actor, {
      idempotency_key: "cursor-seed",
      target: { kind: "backroom", alias: "al1c3" },
    });
    const url = new URL("https://spawn.test/api/v1/external-work/conversations");
    url.searchParams.set("cursor", opened.conversation_id);
    const valid = await routeAgentConversations(new Request(url), f.ports);
    expect(valid?.status).toBe(200);
    url.searchParams.append("cursor", opened.conversation_id);
    await expect(
      routeAgentConversations(new Request(url), f.ports),
    ).rejects.toMatchObject({ code: "INVALID_EXTERNAL_REQUEST", status: 422 });
  });
  it("recovers a legacy message-less open even after an ordinary send uses its suffix", () => {
    const f = fixture();
    const target = { kind: "backroom", alias: "al1c3" };
    const input = { target, idempotency_key: "legacy" };
    const original = f.store.open(actor, input);
    f.sql.exec("UPDATE agent_conversation_keys SET digest=? WHERE installation=? AND key=?",
      hash({ target }), actor.installation_id, input.idempotency_key);
    const later = f.store.send(actor, {
      conversation_id: original.conversation_id, idempotency_key: "legacy:open", body: "Ordinary send",
    });
    const before = f.snapshot();
    const reopened = new AgentConversationStore(f.sql, (fn) => f.sql.transaction(fn), () => 1800000000100);
    expect(reopened.open(actor, input)).toEqual(later);
    expect(() => reopened.open(actor, { ...input, message: "Ordinary send" })).toThrow(
      expect.objectContaining({ code: "CONVERSATION_LEGACY_OPEN_UNVERIFIED", status: 409 }),
    );
    expect(f.snapshot()).toBe(before);
  });

  it.each(["Original", "Different"])("rejects fresh opening collisions with ordinary message keys, body=%s", (message) => {
    const f = fixture();
    const target = { kind: "backroom", alias: "al1c3" };
    const original = f.store.open(actor, { target, idempotency_key: "first" });
    f.store.send(actor, {
      conversation_id: original.conversation_id, idempotency_key: "next:open", body: "Original",
    });
    const before = f.snapshot();
    expect(() => f.store.open(actor, { target, idempotency_key: "next", message })).toThrow(
      expect.objectContaining({ code: "CONVERSATION_IDEMPOTENCY_CONFLICT", status: 409 }),
    );
    expect(f.snapshot()).toBe(before);
    const empty = f.store.open(actor, { target, idempotency_key: "next" });
    expect(empty.messages).toHaveLength(1);
    expect(f.store.open(actor, { target, idempotency_key: "next" })).toEqual(empty);
    expect(() => f.store.open(actor, { target, idempotency_key: "next", message: "Original" })).toThrow(
      expect.objectContaining({ code: "CONVERSATION_IDEMPOTENCY_CONFLICT", status: 409 }),
    );
  });

  it("rejects a POST body with duplicate JSON keys instead of last-wins", async () => {
    const f = fixture();
    const before = f.snapshot();
    const rawReq = (body: string) =>
      new Request("https://spawn.test/api/v1/external-work/conversations", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
    await expect(
      routeAgentConversations(
        rawReq(
          '{"idempotency_key":"open","message":"First","message":"Hello",' +
            '"target":{"kind":"backroom","alias":"al1c3"}}',
        ),
        f.ports,
      ),
    ).rejects.toMatchObject({ code: "INVALID_JSON", status: 422 });
    expect(f.snapshot()).toBe(before);
    // Control: the same body without the duplicate still opens.
    const ok = await routeAgentConversations(
      rawReq(
        '{"idempotency_key":"open","message":"Hello",' +
          '"target":{"kind":"backroom","alias":"al1c3"}}',
      ),
      f.ports,
    );
    expect(ok?.status).toBe(200);
  });
});
