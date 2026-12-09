import { describe, expect, it } from "vitest";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import type { BullServicePorts } from "../src/external-work/bull-service-http";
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

function fixture() {
  const sql = new TestSql();
  let now = 1800000000000;
  const store = new AgentConversationStore(
    sql,
    (fn) => sql.transaction(fn),
    () => ++now,
  );
  const ports = {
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
    // Selection input is refused before any port is used.
    bullServices: {} as BullServicePorts,
  };
  const post = (path: string, contentType: string | null, body: unknown) =>
    routeAgentConversations(
      new Request(
        "https://spawn.test/api/v1/external-work/conversations" + path,
        {
          method: "POST",
          headers: contentType === null ? {} : { "content-type": contentType },
          // A Uint8Array body carries no implicit content type.
          body: new TextEncoder().encode(JSON.stringify(body)),
        },
      ),
      ports,
    );
  return { sql, post };
}

// RFC 9110 section 8.3.1: type and subtype are case-insensitive, and optional
// whitespace may surround the ";" before a parameter.
const equivalent = [
  "application/json",
  "application/json; charset=utf-8",
  "Application/JSON",
  "APPLICATION/JSON;charset=UTF-8",
  "application/json ; charset=utf-8",
  "application/json\t;charset=utf-8",
];
const other = [
  null,
  "text/plain",
  "application/jsonx",
  "application/json-seq",
  "application/x-json",
  "text/plain; application/json",
];

describe("external-work routes read the JSON media type as RFC 9110 defines it", () => {
  it.each(equivalent)("opens a conversation sent as %j", async (type) => {
    const f = fixture();
    try {
      const response = await f.post("", type, {
        idempotency_key: "open",
        target: { kind: "installation", installation_id: "peer" },
        message: "Hello",
      });
      expect(response?.status).toBe(200);
      const { data } = (await response!.json()) as {
        data: { messages: { body: string }[] };
      };
      expect(data.messages.map((message) => message.body)).toEqual(["Hello"]);
    } finally {
      f.sql.db.close();
    }
  });

  it.each(equivalent)(
    "reads a Bull service selection sent as %j far enough to validate it",
    async (type) => {
      const f = fixture();
      try {
        await expect(
          f.post("/bull-service-hires", type, { room_id: "engineering" }),
        ).rejects.toMatchObject({
          code: "INVALID_EXTERNAL_REQUEST",
          status: 422,
        });
      } finally {
        f.sql.db.close();
      }
    },
  );

  it.each(other)("still answers 415 for %j on both routers", async (type) => {
    const f = fixture();
    try {
      for (const path of ["", "/bull-service-hires"]) {
        await expect(
          f.post(path, type, {
            idempotency_key: "open",
            target: { kind: "installation", installation_id: "peer" },
          }),
        ).rejects.toMatchObject({ code: "JSON_REQUIRED", status: 415 });
      }
    } finally {
      f.sql.db.close();
    }
  });
});
