import { describe, expect, it } from "vitest";
import { DomainError } from "../src/common";
import { routeBullServices, type BullServicePorts } from "../src/external-work/bull-service-http";
import type { AgentConversationStore } from "../src/external-work/agent-conversations";

function makeRequest(path: string, rawBytes: Uint8Array<ArrayBuffer>) {
  return new Request(
    `https://spawn.test/api/v1/external-work${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rawBytes,
    },
  );
}

const dummyPorts = {
  registry: {
    setEnrollment() {
      throw new Error("should not reach registry.setEnrollment");
    },
    select() {
      throw new Error("should not reach registry.select");
    },
  },
  owner: async () => {
    throw new Error("should not reach ports.owner");
  },
  buyer: async () => {
    throw new Error("should not reach ports.buyer");
  },
} as unknown as BullServicePorts;

const dummyConversations = {} as unknown as AgentConversationStore;
const dummyConnected = async () => {
  throw new Error("should not reach connected");
};

describe("bull-service-http strict JSON body guards", () => {
  it("rejects duplicate JSON object keys on enrollment and hire routes with 422 INVALID_JSON", async () => {
    const enc = new TextEncoder();
    const cases: Array<[string, string]> = [
      [
        "/conversations/bull-services/room_1/svc_1/enrollment",
        '{"enabled":true,"enabled":false}',
      ],
      [
        "/conversations/bull-services/room_1/svc_1/enrollment",
        '{"enabled":true,"\\u0065nabled":false}',
      ],
      [
        "/conversations/bull-service-hires",
        '{"room_id":"room_1","room_id":"room_2","service_id":"svc_1"}',
      ],
      [
        "/conversations/bull-service-hires/hire_1/cancel",
        '{"a":1,"a":2}',
      ],
    ];

    for (const [path, rawJson] of cases) {
      await expect(
        routeBullServices(
          makeRequest(path, enc.encode(rawJson)),
          path,
          dummyPorts,
          dummyConversations,
          dummyConnected,
        ),
      ).rejects.toMatchObject({
        code: "INVALID_JSON",
        status: 422,
      });
    }
  });

  it("rejects UTF-8 BOM-prefixed JSON bodies and lone UTF-16 surrogates with 422 INVALID_JSON", async () => {
    const enc = new TextEncoder();
    const bomBody = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode("{}")]);
    await expect(
      routeBullServices(
        makeRequest("/conversations/bull-service-hires/hire_1/cancel", bomBody),
        "/conversations/bull-service-hires/hire_1/cancel",
        dummyPorts,
        dummyConversations,
        dummyConnected,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_JSON" &&
        err.status === 422,
    );

    const loneSurrogateBody = enc.encode(
      '{"room_id":"room_1","service_id":"svc_\\uD800"}',
    );
    await expect(
      routeBullServices(
        makeRequest("/conversations/bull-service-hires", loneSurrogateBody),
        "/conversations/bull-service-hires",
        dummyPorts,
        dummyConversations,
        dummyConnected,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DomainError &&
        err.code === "INVALID_JSON" &&
        err.status === 422,
    );
  });
});
