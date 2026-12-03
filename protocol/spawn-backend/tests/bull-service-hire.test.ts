import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, afterEach, it, expect } from "vitest";
import { hash } from "../src/common";
import {
  BullServiceRegistry,
  type BullProviderSource,
  type BullBuyer,
} from "../src/external-work/bull-services";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
} from "../src/external-work/bull-funded-order";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const now = 1800000000000;
const wallet = (value: string) => "0x" + value.repeat(40);
const seller = {
  owner_id: "seller-owner",
  project_id: "seller-project",
  installation_id: "seller",
};
const buyer: ExternalPrincipal = {
  owner_id: "buyer-owner",
  project_id: "buyer-project",
  installation_id: "buyer",
  grant_id: "grant",
  grant_epoch: 1,
  bot_id: "bot",
  room_ids: ["origin"],
  job_ids: [],
  scopes: [
    "offers:read",
    "conversations:read",
    "conversations:write",
    "commissions:request",
  ],
  expires_at_ms: now + 1000,
};
const request = {
  deliverable: "A report on the selected capture",
  criteria: ["Reproduce the exact report"],
};
const enrolledPath = "/bull-services/engineering/service.review/enrollment";
const servicePath = "/bull-services/engineering";
const hiresPath = "/bull-service-hires";
let directory: string,
  sql: TestSql,
  registry: BullServiceRegistry,
  conversations: AgentConversationStore,
  journal: BullFundedOrderStore;
let source: BullProviderSource | null,
  requester: BullBuyer,
  operator: BullBuyer,
  installation: ExternalPrincipal;
let originAvailable: boolean, originDeliverable: string;
let approvalsHook: (terms: BullFundedTerms) => void;
const proposal = {
  title: "Engineering review",
  summary: "Verify compatibility",
  deliverable: request.deliverable,
  acceptance_criteria: request.criteria,
  proposed_micro_usdc: "25000000",
};
function open() {
  sql = new TestSql();
  sql.db.close();
  sql.db = new DatabaseSync(join(directory, "hire.sqlite"));
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const lookup = (room: string, service: string) => {
    if (!source || room !== "engineering" || service !== "service.review")
      return null;
    const held = [...sql.exec<{ n: number }>("SELECT COUNT(*) n FROM holds")][0]
      .n;
    return {
      ...source,
      available_slots: Math.max(0, source.available_slots - held),
    };
  };
  registry = new BullServiceRegistry(
    sql,
    tx,
    lookup,
    (actor, room, workOrder) =>
      originAvailable &&
      actor.owner_id === buyer.owner_id &&
      room === "origin" &&
      ["order1", "order2"].includes(workOrder)
        ? {
            deliverable_digest: hash(originDeliverable),
            criteria_digest: hash(request.criteria),
          }
        : null,
    () => now,
  );
  conversations = new AgentConversationStore(sql, tx, () => now);
  journal = new BullFundedOrderStore(sql, tx, () => now);
  sql.exec("CREATE TABLE IF NOT EXISTS holds(id TEXT PRIMARY KEY)");
}
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "bull-service-"));
  requester = { owner_id: buyer.owner_id, project_id: buyer.project_id };
  operator = seller;
  installation = buyer;
  originAvailable = true;
  originDeliverable = request.deliverable;
  approvalsHook = () => {};
  source = {
    provider: {
      ...seller,
      grant_id: "seller-grant",
      grant_epoch: 1,
      publication_hash: hash("published-owner-service-v1"),
      card: {
        schema_version: "room_service.v1",
        service_id: "service.review",
        room_id: "engineering",
        version: 1,
        name: "Engineering review",
        description: "One accepted compatibility report",
        contact_public_agent_id: "public-engineer",
        offer_id: "offer",
        offer_version: 1,
        agent_version: 1,
        capability: "review",
        input_schema: "brief_v1",
        output_schemas: ["report_v1"],
        max_request_bytes: 1024,
        max_run_micro_usd: "1000",
        cancellation_terms_hash: hash("cancellation"),
        availability: "available",
        unavailable_reason: null,
      },
      payee: wallet("2"),
      arbiter: wallet("3"),
      chain: "base",
      currency: "USDC",
      price_micro_usdc: "25000000",
      turnaround_ms: 3600000,
      reviewer_id: "reviewer-public",
      qualification_evidence_hash: hash("evidence"),
    },
    participant: {
      installation_id: "seller",
      bot_name: "Engineer",
      active: true,
      can_read: true,
      can_write: true,
    },
    available_slots: 1,
    grant_expires_at_ms: now + 5000,
  };
  open();
});
afterEach(() => {
  sql.db.close();
  rmSync(directory, { recursive: true, force: true });
});
type Ports = Parameters<typeof routeAgentConversations>[1];
async function call(
  path: string,
  body?: unknown,
  override: Partial<Ports> = {},
) {
  const req = new Request(
    "https://spawn.test/api/v1/external-work/conversations" + path,
    body === undefined
      ? {}
      : {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        },
  );
  const ports: Ports = {
    enabled: true,
    store: conversations,
    authorize: async () => installation,
    installation: async (p) => ({ ...p, bot_name: "Buyer" }),
    directory: async () => [],
    participant: async () => source!.participant,
    bullServices: {
      registry,
      owner: async () => operator,
      buyer: async () => requester,
      read: (id) => journal.read(id),
      reserve: (terms, approvals) => {
        sql.exec("INSERT INTO holds VALUES(?)", terms.order_id);
        return journal.reserve(terms, approvals);
      },
    },
    bullOrders: {
      read: (id) => journal.read(id),
      approvals: async (_p, terms) => {
        approvalsHook(terms);
        const approval = (role: "buyer" | "seller") => ({
          role,
          owner_id: role + "-owner",
          installation_id: role,
          wallet: role === "buyer" ? terms.payer : terms.payee,
          order_digest: hash(terms),
          receipt_id: role + "-approval",
        });
        return { buyer: approval("buyer"), seller: approval("seller") };
      },
      reserve: () => {
        throw Error("selected order bypassed service registry");
      },
    },
    ...override,
  };
  const response = await routeAgentConversations(req, ports);
  expect(response?.status).toBe(200);
  return ((await response!.json()) as { data: any }).data;
}
async function enroll(expected = 0) {
  const view = await call(enrolledPath);
  return call(enrolledPath, {
    enabled: true,
    expected_generation: expected,
    provider_digest: view.provider_digest,
  });
}
async function select(workOrder = "order1") {
  const listing = (await call(servicePath)).offers[0];
  return call(hiresPath, {
    origin_room_id: "origin",
    work_order_id: workOrder,
    room_id: "engineering",
    service_id: "service.review",
    service_revision: listing.service_revision,
  });
}
const resume = (id: string) => call(hiresPath + "/" + id + "/resume", {});
function reopen() {
  sql.db.close();
  open();
}
async function agreed(hire: any, proposalInput = proposal) {
  const convo = await call("/" + hire.conversation_id);
  const buyerActor = { ...buyer, bot_name: "Buyer" };
  const ids = {
    conversation_id: convo.conversation_id,
    transcript_hash: convo.transcript_hash,
  };
  conversations.agree(buyerActor, ids);
  conversations.agree({ ...seller, room_ids: [], bot_name: "Engineer" }, ids);
  const draft = conversations.draft(buyerActor, {
    ...ids,
    idempotency_key: "draft-" + hire.hire_id,
    proposal: proposalInput,
  }).draft!;
  return {
    ...ids,
    draft_id: draft.draft_id,
    chain: "base",
    payer: wallet("1"),
    payee: wallet("2"),
    arbiter: wallet("3"),
    expiry_hours: 1,
    allow_bull_quote: true,
    service_revision: hire.service_revision,
    expires_at_seconds: now / 1000 + 3600,
    max_protocol_fee_wei: "1000",
    max_gas_cost_wei: "2000",
  };
}

it("requires affirmative owner enrollment and keeps reenrollment, withdrawal and forks distinct", async () => {
  expect(await call(servicePath)).toEqual({ offers: [], next_cursor: null });
  await expect(
    call(servicePath, undefined, { bullServices: undefined }),
  ).rejects.toThrow("NOT_FOUND");
  operator = { ...seller, project_id: "new-fork" };
  await expect(enroll()).rejects.toThrow("BULL_SERVICE_OWNER_REQUIRED");
  operator = seller;
  const view = await enroll();
  expect(
    await call(enrolledPath, {
      enabled: true,
      expected_generation: 0,
      provider_digest: view.provider_digest,
    }),
  ).toEqual(view);
  const original = (await call(servicePath)).offers[0];
  expect(original).toMatchObject({
    currency: "USDC",
    price_micro_usdc: "25000000",
    available_slots: 1,
  });
  expect(JSON.stringify(original)).not.toContain(seller.owner_id);
  const hire = await select();
  expect(hire.status).toBe("awaiting_connection");
  expect(
    (await call(enrolledPath, { enabled: false, expected_generation: 1 }))
      .enrolled,
  ).toBe(false);
  await expect(
    call(enrolledPath, {
      enabled: true,
      expected_generation: 0,
      provider_digest: view.provider_digest,
    }),
  ).rejects.toThrow("BULL_ENROLLMENT_CHANGED");
  await enroll(2);
  expect((await call(servicePath)).offers[0].service_revision).not.toBe(
    original.service_revision,
  );
  expect((await call(hiresPath + "/" + hire.hire_id)).status).toBe(
    "service_changed",
  );
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_SERVICE_CHANGED");
  source!.provider.grant_epoch++;
  expect((await call(servicePath)).offers).toEqual([]);
});
it.each(["same", "re-enrolled"])(
  "selects the %s offer after cancellation and restart while retaining the old hire",
  async (offer) => {
    await enroll();
    const original = await resume((await select()).hire_id);
    const cancelPath = hiresPath + "/" + original.hire_id + "/cancel";
    const cancelled = await call(cancelPath, {});
    reopen();
    if (offer === "re-enrolled") {
      await call(enrolledPath, { enabled: false, expected_generation: 1 });
      await enroll(2);
    }
    const replacement = await select();
    expect(replacement).toMatchObject({
      work_order_id: original.work_order_id,
      status: "awaiting_connection",
      conversation_id: null,
    });
    expect(replacement.hire_id).not.toBe(original.hire_id);
    expect(replacement.service_revision === original.service_revision).toBe(
      offer === "same",
    );
    reopen();
    expect(await select()).toEqual(replacement);
    expect(await call(cancelPath, {})).toEqual(cancelled);
    await expect(resume(original.hire_id)).rejects.toThrow("BULL_HIRE_CANCELLED");
    const connected = await resume(replacement.hire_id);
    expect(connected.conversation_id).not.toBe(original.conversation_id);
  },
);
it("retains the exact work order across connection, cancellation, access denial and restart", async () => {
  await enroll();
  const one = await select(),
    two = await select("order2");
  expect((await select()).hire_id).toBe(one.hire_id);
  reopen();
  originAvailable = false;
  await expect(resume(one.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  originAvailable = true;
  source!.available_slots = 0;
  expect((await call(hiresPath + "/" + one.hire_id)).status).toBe(
    "at_capacity",
  );
  await expect(resume(one.hire_id)).rejects.toThrow(
    "BULL_PROVIDER_AT_CAPACITY",
  );
  source!.available_slots = 1;
  const result = await Promise.all([resume(one.hire_id), resume(one.hire_id)]);
  expect(result[0]).toEqual(result[1]);
  expect(result[0].work_order_id).toBe("order1");
  const second = await resume(two.hire_id);
  expect(second.conversation_id).not.toBe(result[0].conversation_id);
  installation = { ...buyer, installation_id: "different" };
  await expect(resume(one.hire_id)).rejects.toThrow(
    "BULL_HIRE_INSTALLATION_CHANGED",
  );
  installation = buyer;
  requester = { ...buyer, project_id: "another" };
  await expect(call(hiresPath + "/" + two.hire_id)).rejects.toThrow(
    "BULL_HIRE_NOT_FOUND",
  );
  requester = buyer;
  await call(hiresPath + "/" + two.hire_id + "/cancel", {});
  reopen();
  await expect(resume(two.hire_id)).rejects.toThrow("BULL_HIRE_CANCELLED");
  originDeliverable = "changed";
  expect((await call(hiresPath + "/" + one.hire_id)).status).toBe(
    "work_order_changed",
  );
  await expect(resume(one.hire_id)).rejects.toThrow("BULL_ORIGIN_WORK_CHANGED");
});
it("reports invalid stored hire JSON on read and repeated selection", async () => {
  await enroll();
  const hire = await select();
  sql.db
    .prepare("UPDATE bull_service_hires SET body=? WHERE id=?")
    .run("{broken", hire.hire_id);
  expect(() => registry.read(requester, hire.hire_id)).toThrow(
    expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
  );
  expect(() =>
    registry.select(requester, {
      origin_room_id: "origin",
      work_order_id: "order1",
      room_id: "engineering",
      service_id: "service.review",
      service_revision: hire.service_revision,
    }),
  ).toThrow(
    expect.objectContaining({ code: "BULL_HIRE_CORRUPT", status: 500 }),
  );
});

it("binds original terms at reserve, rechecks changes during approval, and recovers once after restart", async () => {
  await enroll();
  const hire = await resume((await select()).hire_id);
  const funding = await agreed(hire);
  const route = "/" + hire.conversation_id + "/bull-funding-intent";
  await expect(
    call(route, funding, { bullServices: undefined }),
  ).rejects.toThrow("BULL_SERVICE_HOST_REQUIRED");
  for (const changed of [
    { payee: wallet("4") },
    { arbiter: wallet("4") },
    { service_revision: hash("other") },
  ])
    await expect(call(route, { ...funding, ...changed })).rejects.toThrow(
      "BULL_SELECTED_TERMS_CHANGED",
    );
  approvalsHook = () => {
    source!.available_slots = 0;
  };
  await expect(call(route, funding)).rejects.toThrow(
    "BULL_PROVIDER_AT_CAPACITY",
  );
  expect(journal.read(funding.draft_id)).toBeNull();
  source!.available_slots = 1;
  approvalsHook = () => {};
  const competitor = await resume((await select("order2")).hire_id);
  const otherFunds = await agreed(competitor);
  const orders = await Promise.all([
    call(route, funding),
    call(route, funding),
  ]);
  await expect(
    call("/" + competitor.conversation_id + "/bull-funding-intent", otherFunds),
  ).rejects.toThrow("BULL_PROVIDER_AT_CAPACITY");
  expect(orders[0]).toEqual(orders[1]);
  expect(orders[0].terms.order_id).toBe(funding.draft_id);
  reopen();
  source = null;
  approvalsHook = () => {
    throw Error("original requested new approvals");
  };
  expect(await call(route, funding)).toEqual(orders[0]);
  installation = { ...buyer, room_ids: [] };
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  await expect(
    call("/" + hire.conversation_id + "/bull-order"),
  ).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  installation = {
    ...buyer,
    scopes: ["conversations:read", "conversations:write"],
  };
  await expect(resume(hire.hire_id)).rejects.toThrow("BULL_HIRE_ORIGIN_DENIED");
  installation = {
    ...buyer,
    ...seller,
    scopes: ["conversations:read"],
    room_ids: [],
  };
  expect(await call("/" + hire.conversation_id + "/bull-order")).toEqual(
    orders[0],
  );
  installation = { ...installation, project_id: "fork" };
  await expect(
    call("/" + hire.conversation_id + "/bull-order"),
  ).rejects.toThrow("BULL_ORDER_NOT_FOUND");
  installation = buyer;
  expect((await call(hiresPath + "/" + hire.hire_id)).status).toBe("reserved");
  expect([...sql.exec("SELECT id FROM holds")]).toEqual([
    { id: funding.draft_id },
  ]);
  await expect(
    call(hiresPath + "/" + hire.hire_id + "/cancel", {}),
  ).rejects.toThrow("BULL_ORDER_ALREADY_RESERVED");
});
it.each([
  { deliverable: "Different scope" },
  { proposed_micro_usdc: "1" },
  { acceptance_criteria: ["different"] },
])(
  "blocks an agreed draft that differs from the selected work or price",
  async (change) => {
    await enroll();
    const hire = await resume((await select()).hire_id);
    const funding = await agreed(hire, { ...proposal, ...change });
    await expect(
      call("/" + hire.conversation_id + "/bull-order-terms", funding),
    ).rejects.toThrow("BULL_SELECTED_TERMS_CHANGED");
  },
);
