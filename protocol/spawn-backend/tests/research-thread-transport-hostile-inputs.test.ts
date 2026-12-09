import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import * as wire from "../src/core/research-exchange.mjs";
import { ResearchThreadTransport } from "../src/core/research-thread-transport.mjs";

const sha256 = (s: string): `sha256:${string}` =>
  `sha256:${createHash("sha256").update(s).digest("hex")}`;

function makeDb() {
  const db = new DatabaseSync(":memory:");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return { db, sql };
}

describe("research-thread-transport hostile proxy and single-read input guards", () => {
  it("normalizes revoked proxy, array, and throwing-getter scopes to RESEARCH_SCOPE and reads scope fields once", () => {
    const { db, sql } = makeDb();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();
      const throwingMessageError = Object.defineProperty({}, "message", {
        enumerable: true,
        get() {
          throw new RangeError("message getter failed");
        },
      });

      const arrayScope = Object.assign([], { project_ref: "proj-a", room_ref: "room-a" });
      expect(
        () => new ResearchThreadTransport(sql as never, (fn) => fn(), arrayScope as never, wire, sha256, () => true),
      ).toThrow("RESEARCH_SCOPE");
      expect(
        () =>
          new ResearchThreadTransport(sql as never, (fn) => fn(), revocable.proxy as never, wire, sha256, () => true),
      ).toThrow("RESEARCH_SCOPE");

      for (const hostile of [revocable.proxy, throwingMessageError, new TypeError("boom")]) {
        const throwingScope = Object.defineProperty({ project_ref: "proj-a" }, "room_ref", {
          enumerable: true,
          get() {
            throw hostile;
          },
        });
        expect(
          () =>
            new ResearchThreadTransport(sql as never, (fn) => fn(), throwingScope as never, wire, sha256, () => true),
        ).toThrow("RESEARCH_SCOPE");
      }

      let roomReads = 0;
      let projReads = 0;
      const singleReadScope = {
        get room_ref() {
          roomReads++;
          if (roomReads > 1) throw new Error("room_ref read twice");
          return "room-a";
        },
        get project_ref() {
          projReads++;
          if (projReads > 1) throw new Error("project_ref read twice");
          return "proj-a";
        },
      };
      const t = new ResearchThreadTransport(sql as never, (fn) => fn(), singleReadScope, wire, sha256, () => true);
      expect(t).toBeInstanceOf(ResearchThreadTransport);
      expect(roomReads).toBe(1);
      expect(projReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("normalizes revoked or deceptive proxies in receive() and acknowledge() to RESEARCH_PACKET / RESEARCH_ACK", () => {
    const { db, sql } = makeDb();
    try {
      const transport = new ResearchThreadTransport(
        sql as never,
        (fn) => fn(),
        { project_ref: "proj-a", room_ref: "room-a" },
        wire,
        sha256,
        () => true,
        () => 1_000,
      );
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      expect(() => transport.receive(revocable.proxy as never, "sub")).toThrow("RESEARCH_PACKET");
      expect(() => transport.acknowledge(revocable.proxy as never, "sub")).toThrow("RESEARCH_ACK");

      // Deceptive proxy that passes shape() descriptors but throws on property get
      const deceptivePacket = new Proxy(
        {
          coordinator: { room_ref: "room-a", project_ref: "proj-a" },
          delivery_id: sha256("d"),
          previous_delivery_id: null,
          envelope_sha256: sha256("e"),
          envelope: {},
        },
        {
          get() {
            throw revocable.proxy;
          },
        },
      );
      expect(() => transport.receive(deceptivePacket as never, "sub")).toThrow("RESEARCH_PACKET");

      const deceptiveAck = new Proxy(
        { delivery_id: sha256("d"), envelope_sha256: sha256("e") },
        {
          get() {
            throw revocable.proxy;
          },
        },
      );
      expect(() => transport.acknowledge(deceptiveAck as never, "sub")).toThrow("RESEARCH_ACK");

      // Valid packet header with a revoked-proxy envelope must normalize to RESEARCH_INVALID (both receive and append)
      const packetWithRevokedEnvelope = {
        coordinator: { room_ref: "room-a", project_ref: "proj-a" },
        delivery_id: sha256("d"),
        previous_delivery_id: null,
        envelope_sha256: sha256("e"),
        envelope: revocable.proxy,
      };
      expect(() => transport.receive(packetWithRevokedEnvelope as never, "sub")).toThrow("RESEARCH_INVALID");
      expect(() => transport.append(revocable.proxy as never, "sub")).toThrow("RESEARCH_INVALID");
    } finally {
      db.close();
    }
  });
});
