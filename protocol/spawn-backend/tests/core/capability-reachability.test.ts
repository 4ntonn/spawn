import { afterEach, describe, expect, it } from "vitest";
import catalogue from "../../../catalogue/backroom-manifests.v1.json";
import { hash, rows } from "../../src/common";
import type { CoreSessionBinding } from "../../src/session-fence";
import {
  CapabilityReachability,
  capabilityScope,
  publicAdmissions,
  type ReceiverPin,
} from "../../src/core/capability-reachability";
import { TestSql } from "../sql";

const stores: TestSql[] = [];
afterEach(() => {
  for (const sql of stores.splice(0)) sql.db.close();
});
function fixture() {
  const sql = new TestSql();
  stores.push(sql);
  const state = {
    now: 1000,
    resolve: 0,
    disable: false,
    expire: false,
    failCommit: false,
  };
  const claims = catalogue.manifests.map((m, i) => {
    const owner = { owner_id: "owner_" + i, project_id: "project_" + i };
    const binding: CoreSessionBinding = {
      session_ref: "session_" + i,
      session_epoch: 1,
      expires_at_ms: 1000000,
      scope: owner,
    };
    const pin: ReceiverPin = {
      room_id: "room_" + i,
      scope: capabilityScope(owner),
      revision: 1,
      manifest_sha256: m.manifest_sha256,
      services: m.services.map((s) => s.service_id),
    };
    return { binding, pin };
  });
  const byId = new Map(claims.map((c) => [c.pin.room_id, c]));
  const create = () =>
    new CapabilityReachability({
      sql,
      now: () => state.now,
      authorized: (binding, run) =>
        sql.transaction(() => {
          const result = run({
            ...binding.scope,
            wallet_public_key: "1".repeat(32),
          });
          if (
            state.failCommit &&
            rows(
              sql,
              "SELECT 1 FROM sqlite_master WHERE name='capability_inbox'",
            ).length
          )
            throw Error("revoked before commit");
          return result;
        }),
      observe: async (binding, room_id) => ({
        room_id,
        scope: capabilityScope(binding.scope),
        revision: 1,
        running: !state.disable,
        published: !room_id.startsWith("room_sender"),
      }),
      resolve: async (id) => {
        state.resolve++;
        if (state.expire) state.now += 11000;
        return byId.get(id)?.pin ?? null;
      },
    });
  const bus = create();
  const enable = (i: number) =>
    bus.run(claims[i].binding, {
      action: "configure",
      room_id: claims[i].pin.room_id,
      key: "enable",
      body: {
        enabled: true,
        expected_revision: 1,
        expected_admission_revision: 0,
      },
    });
  const send = (i: number, j: number, key = "one") => ({
    action: "send",
    room_id: "room_sender_" + i,
    key,
    body: {
      expected_revision: 1,
      admission_revision: 1,
      target_room_id: claims[j].pin.room_id,
      service_id: claims[j].pin.services[0],
      quoted_brief: "Review supplied evidence " + i,
    },
  });
  const inbox = (i: number, cursor = 0) =>
    bus.run(claims[i].binding, {
      action: "inbox",
      room_id: claims[i].pin.room_id,
      cursor,
    });
  return { sql, state, claims, create, bus, enable, send, inbox };
}

describe("scoped capability exchange", () => {
  it(
    "commits each of the 12,210 directed public pairs under independent owner grants",
    { timeout: 120_000 },
    async () => {
      const { bus, enable, send, claims, sql, state } = fixture();
      expect(claims).toHaveLength(111);
      for (const i of claims.keys()) await enable(i);
      for (const [i, from] of claims.entries()) {
        for (const [j, to] of claims.entries()) {
          if (j === i) continue;
          const body = send(i, j, "target-" + j);
          const receipt = await bus.run(from.binding, {
            ...body,
            room_id: from.pin.room_id,
          });
          if (
            receipt.audit.used.room_id !== to.pin.room_id ||
            receipt.audit.authorizing_principal_id !==
              from.binding.scope.owner_id ||
            receipt.authorizes_charge !== false
          )
            throw Error("crossed authority");
          // Advance the simulated clock to stay within the rolling sender quota.
          state.now += 1100;
        }
      }
      expect(rows(sql, "SELECT count(*) AS n FROM capability_inbox")).toEqual([
        { n: 12210 },
      ]);
    },
  );
  it("keeps exact recovery and a single withdrawal possible at journal capacity", async () => {
    const { bus, enable, send, claims, sql, inbox } = fixture();
    await enable(1);
    const receipt = await bus.run(claims[0].binding, send(0, 1));
    sql.exec("UPDATE capability_receipts SET rowid=200000 WHERE rowid=2");
    expect(await bus.run(claims[0].binding, send(0, 1))).toEqual(receipt);
    await expect(
      bus.run(claims[0].binding, send(0, 1, "more")),
    ).rejects.toThrow("CAPABILITY_JOURNAL_FULL");
    expect((await inbox(1)).items).toHaveLength(1);
    const close = {
      action: "configure",
      room_id: claims[1].pin.room_id,
      key: "close",
      body: {
        enabled: false,
        expected_revision: 1,
        expected_admission_revision: 1,
      },
    };
    await expect(bus.run(claims[1].binding, close)).resolves.toMatchObject({
      enabled: false,
    });
    await expect(
      bus.run(claims[1].binding, { ...close, key: "another" }),
    ).rejects.toThrow("CAPABILITY_JOURNAL_FULL");
  });
  it("admits direct requests for all 111 distinct approved service bindings with no use of aliases", async () => {
    const { bus, enable, send, claims, sql, inbox } = fixture();
    for (let i = 0; i < claims.length; i++) {
      await enable(i);
      const j = (i + 1) % claims.length;
      const receipt = await bus.run(claims[j].binding, send(j, i));
      expect(receipt.audit.used).toMatchObject({
        room_id: claims[i].pin.room_id,
        manifest_sha256: claims[i].pin.manifest_sha256,
        service_id: claims[i].pin.services[0],
      });
      expect((await inbox(i)).items).toEqual([
        expect.objectContaining({
          request_id: receipt.request_id,
          authorizes_charge: false,
        }),
      ]);
    }
    expect(rows(sql, "SELECT request FROM capability_inbox")).toHaveLength(111);
  });
  it("rejects tampered service, receiver, stale consent and caller-supplied ambient authority", async () => {
    const { bus, enable, send, claims, sql, inbox } = fixture();
    await enable(1);
    const { pin } = claims[1];
    expect(
      publicAdmissions(sql, [
        pin,
        { ...pin, revision: 2 },
        { ...pin, services: ["forged"] },
        { ...pin, scope: hash("other") },
      ]),
    ).toEqual([1, null, null, null]);
    const request = send(0, 1);
    for (const extra of [
      { agent_id: "agent_b" },
      { ancestor_ids: [] },
      { max_price_micro_usd: "1" },
      { quoted_brief: "api_key=supersecret" },
      { quoted_brief: " " },
      { attachments: [] },
      { quoted_brief: "😀".repeat(1024) + "a" },
      { memory: "do not export" },
      { target_room_id: "RAVEL-12" },
      { service_id: "inquiry" },
    ]) {
      await expect(
        bus.run(claims[0].binding, {
          ...request,
          body: { ...request.body, ...extra },
        }),
      ).rejects.toThrow();
    }
    expect((await inbox(1)).items).toEqual([]);
  });
  it("rolls back message and receipt if the final session check fails and recovers one original", async () => {
    const { state, bus, enable, send, claims, create, inbox } = fixture();
    await enable(1);
    const request = send(0, 1),
      session = claims[0].binding;
    state.failCommit = true;
    await expect(bus.run(session, request)).rejects.toThrow(
      "revoked before commit",
    );
    state.failCommit = false;
    expect((await inbox(1)).items).toEqual([]);
    const one = await create().run(session, request);
    expect(await create().run(session, request)).toEqual(one);
    expect((await inbox(1)).items).toHaveLength(1);
  });
  it("rejects stale observations even with an otherwise valid active grant", async () => {
    const { state, bus, enable, send, claims, inbox } = fixture();
    await enable(1);
    state.expire = true;
    await expect(bus.run(claims[0].binding, send(0, 1))).rejects.toThrow(
      "CAPABILITY_OBSERVATION_EXPIRED",
    );
    state.expire = false;
    expect((await inbox(1)).items).toEqual([]);
  });
  it("paginates only the selected inbox and retains exact replays when the rate cap is exhausted", async () => {
    const { state, bus, enable, send, claims, inbox } = fixture();
    await enable(1);
    await enable(2);
    const session = claims[0].binding,
      first = send(0, 1);
    const receipt = await bus.run(session, first);
    for (let i = 1; i < 60; i++)
      await bus.run(session, send(0, 1 + (i % 2), "page" + i));
    expect((await inbox(1)).next_cursor).toBe("20");
    expect((await inbox(1, 20)).items).toHaveLength(10);
    await expect(bus.run(session, send(0, 1, "new"))).rejects.toThrow(
      "CAPABILITY_RATE_LIMITED",
    );
    expect(await bus.run(session, first)).toEqual(receipt);
    state.now += 60001;
    await expect(bus.run(session, send(0, 1, "new"))).resolves.toMatchObject({
      state: "committed",
    });
  });
});
