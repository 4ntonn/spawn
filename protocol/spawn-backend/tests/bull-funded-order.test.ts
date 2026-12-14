import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import {
  BullFundedOrderStore,
  type BullFundedTerms,
  type BullOrder,
} from "../src/external-work/bull-funded-order";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";
import { deferredPayment } from "./bull-credit-rpc";

const buyer = "buyer",
  seller = "seller";
const wallet = (n: string) => "0x" + n.repeat(40);
const evmHash = (n: string) => "0x" + n.repeat(64);
const actor = (id: string) => ({
  installation_id: id,
  bot_name: id,
  room_ids: [],
});
const principal = (id: string): ExternalPrincipal => ({
  ...actor(id),
  owner_id: id + "-owner",
  project_id: id + "-project",
  bot_id: id + "-bot",
  grant_id: id + "-grant",
  grant_epoch: 1,
  job_ids: [],
  expires_at_ms: 4e12,
  scopes: ["conversations:read", "conversations:write", "commissions:request"],
});
const releaseTx = evmHash("e"),
  fundingTx = evmHash("a");
const lock = {
  transaction_hash: fundingTx,
  block_hash: evmHash("b"),
  block_number: 20,
  agreement_id: "21",
};
const delivery = {
  revision: 1,
  artifact_hash: hash("checked artifact"),
  receipt_id: "file-v1",
};

describe("funded Bull order through the scoped conversation router", () => {
  let directory: string,
    sql: TestSql,
    store: AgentConversationStore,
    journal: BullFundedOrderStore,
    now: number;
  function reopen() {
    sql = new TestSql();
    sql.db.close();
    sql.db = new DatabaseSync(join(directory, "orders.sqlite"));
    store = new AgentConversationStore(
      sql,
      (fn) => sql.transaction(fn),
      () => now,
    );
    journal = new BullFundedOrderStore(
      sql,
      (fn) => sql.transaction(fn),
      () => now,
    );
  }
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "spawn-bull-orders-"));
    now = 1_800_000_000_000;
    reopen();
  });
  afterEach(() => {
    sql.db.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const active = (id: string) => ({
    ...actor(id),
    active: true,
    can_read: true,
    can_write: true,
  });
  function draft(name = seller) {
    const opened = store.open(
      actor(buyer),
      {
        target: { kind: "installation", installation_id: name },
        idempotency_key: "open-" + name,
        message: "Check this source revision",
      },
      { participant: active(name) },
    );
    const ids = {
      conversation_id: opened.conversation_id,
      transcript_hash: opened.transcript_hash,
    };
    store.agree(actor(buyer), ids);
    store.agree(actor(name), ids);
    const proposed = store.draft(actor(buyer), {
      ...ids,
      idempotency_key: "draft-" + name,
      proposal: {
        title: "Compatibility review",
        summary: "Review pinned source",
        deliverable: "One report",
        acceptance_criteria: ["Reproduce output"],
        proposed_micro_usdc: "25000000",
      },
    });
    return {
      ...ids,
      draft_id: proposed.draft!.draft_id,
      chain: "base",
      payer: wallet("1"),
      payee: wallet("2"),
      arbiter: wallet("3"),
      expiry_hours: 1,
      allow_bull_quote: true,
      service_revision: hash("v1"),
      expires_at_seconds: now / 1000 + 3600,
      max_protocol_fee_wei: "10000",
      max_gas_cost_wei: "20000",
    };
  }

  function approvals(terms: BullFundedTerms): BullOrder["approvals"] {
    function signed(role: "buyer" | "seller") {
      const isBuyer = role === "buyer",
        installation = isBuyer
          ? terms.buyer_installation
          : terms.seller_installation;
      return {
        role,
        owner_id: installation + "-owner",
        installation_id: installation,
        wallet: isBuyer ? terms.payer : terms.payee,
        receipt_id: "approval-" + installation,
        order_digest: hash(terms),
      };
    }
    return { buyer: signed("buyer"), seller: signed("seller") };
  }
  type Ports = Parameters<typeof routeAgentConversations>[1];
  async function call(
    p: ExternalPrincipal,
    id: string,
    body?: unknown,
    override: Partial<Ports> = {},
    suffix = body ? "/bull-funding-intent" : "/bull-order",
  ) {
    const request = new Request(
      "https://spawn.test/api/v1/external-work/conversations/" + id + suffix,
      {
        method: body ? "POST" : "GET",
        ...(body
          ? {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
            }
          : {}),
      },
    );
    const response = await routeAgentConversations(request, {
      store,
      enabled: true,
      authorize: async () => p,
      installation: async (value) => actor(value.installation_id),
      participant: async (value) => active(value),
      directory: async () => [],
      bullOrders: {
        approvals: async (_, terms) => approvals(terms),
        reserve: (terms, signed) => journal.reserve(terms, signed),
        read: (id) => journal.read(id),
      },
      ...override,
    });
    return ((await response!.json()) as { data: BullOrder }).data;
  }
  async function reserve(input = draft()) {
    return call(principal(buyer), input.conversation_id, input);
  }
  function review(order: BullOrder, decision: "accept" | "reject" = "accept") {
    return {
      delivery,
      order_digest: order.order_digest,
      arbiter: wallet("3"),
      owner_id: "independent",
      decision,
      receipt_id: "verdict-1",
    };
  }
  async function funded() {
    const order = await reserve(),
      id = order.terms.order_id;
    journal.bindFundingTransaction(id, fundingTx);
    await journal.confirmFunding(id, async () => lock);
    return journal.admitWork(
      id,
      async () => lock,
      () => id,
    );
  }
  function terminal(order: BullOrder, kind: "release" | "refund") {
    return {
      ...lock,
      kind,
      transaction_hash: releaseTx,
      block_hash: evmHash("c"),
      block_number: 27,
      recipient: kind === "release" ? order.terms.payee : order.terms.payer,
      amount_micro: order.terms.amount_micro,
      contract: order.terms.contract,
      token: order.terms.token,
    };
  }

  it.each(["release", "refund"] as const)(
    "retains the original deferred %s, recovers the verified claim, and pays once across reopen",
    async (kind) => {
      const order = await funded(),
        id = order.terms.order_id;
      if (kind === "release") {
        journal.recordDelivery(id, delivery);
        journal.recordReview(id, review(order));
      } else {
        now = order.terms.expires_at_seconds * 1000 + 1;
      }
      const planned = journal.planSettlement(id, kind, releaseTx);
      const destination = kind === "release" ? order.terms.payee : wallet("7");
      const { rpc, claim, raw, paid, claimed, history } = deferredPayment(
        planned,
        kind,
        destination,
      );
      await expect(
        journal.confirmBaseSettlement(id, rpc),
      ).resolves.toMatchObject({
        status: "settlement_intent",
        settlement_check: "credit_unclaimed",
        terminal: null,
        deferred_credit: { receipt: { transaction_hash: releaseTx, kind } },
      });
      sql.db.close();
      reopen();
      expect(
        (await call(principal(buyer), order.terms.conversation_id))
          .settlement_check,
      ).toBe("credit_unclaimed");
      await expect(
        journal.confirmSettlement(id, async () => terminal(order, kind)),
      ).rejects.toThrow("BULL_ORIGINAL_CLAIM_REQUIRED");
      await expect(
        journal.confirmBaseCreditClaim(id, claim, wallet("8"), rpc),
      ).rejects.toThrow();
      const signedBy = raw.from;
      raw.from = wallet("9");
      await expect(
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
      ).rejects.toThrow();
      raw.from = signedBy;
      const input = raw.input;
      raw.input += "00";
      await expect(
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
      ).rejects.toThrow();
      raw.input = input;
      const amount = paid.data;
      paid.data = "0x" + "0".repeat(64);
      await expect(
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
      ).rejects.toThrow();
      paid.data = amount;
      // A prior withdrawal to an alternate wallet could have consumed this exact credit.
      history.unshift({
        ...claimed,
        transactionHash: evmHash("1"),
        blockNumber: "0x21",
        topics: [...claimed.topics.slice(0, 2), "0x" + "7".repeat(64)],
      });
      await expect(
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
      ).resolves.toMatchObject({
        settlement_check: "credit_unclaimed",
        terminal: null,
      });
      history.shift();
      const missing = await journal.confirmBaseCreditClaim(
        id,
        evmHash("9"),
        destination,
        rpc,
      );
      expect(missing.terminal).toBeNull();
      const [first, second] = await Promise.all([
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
        journal.confirmBaseCreditClaim(id, claim, destination, rpc),
      ]);
      expect(first).toEqual(second);
      expect(first).toMatchObject({
        status: kind === "release" ? "released" : "refunded",
        settlement_intent: { transaction_hash: releaseTx },
        deferred_credit: { receipt: { transaction_hash: releaseTx } },
        terminal: {
          transaction_hash: claim,
          recipient: destination,
          amount_micro: order.terms.amount_micro,
        },
      });
      sql.db.close();
      reopen();
      expect(
        await journal.confirmBaseCreditClaim(
          id,
          claim,
          destination,
          async () => {
            throw new Error("unexpected network read");
          },
        ),
      ).toEqual(first);
      await expect(
        journal.confirmBaseCreditClaim(id, evmHash("8"), destination, rpc),
      ).rejects.toThrow("BULL_ORIGINAL_CLAIM_REQUIRED");
      expect(
        sql.db
          .prepare("SELECT COUNT(*) AS n FROM bull_order_credit_claims")
          .get(),
      ).toEqual({ n: 1 });
    },
  );

  it("refuses a malformed funding or settlement hash with a typed error and accepts mixed-case hex", async () => {
    const input = draft(),
      order = await reserve(input),
      id = order.terms.order_id;
    expect(() => journal.bindFundingTransaction(id, "not-a-hash")).toThrow(
      "INVALID_EXTERNAL_REQUEST",
    );
    expect(() => journal.bindFundingTransaction(id, "0x123")).toThrow(
      "INVALID_EXTERNAL_REQUEST",
    );
    expect(() => journal.planSettlement(id, "release", "not-a-hash")).toThrow(
      "INVALID_EXTERNAL_REQUEST",
    );
    // Hex case carries no meaning: a checksummed hash binds and is stored lowercase.
    journal.bindFundingTransaction(id, "0x" + "A".repeat(64));
    expect(journal.read(id)?.funding_tx).toBe(fundingTx);
    await journal.confirmFunding(id, async () => lock);
    await journal.admitWork(
      id,
      async () => lock,
      () => id,
    );
    journal.recordDelivery(id, delivery);
    journal.recordReview(id, review(order));
    const intent = journal.planSettlement(id, "release", "0x" + "E".repeat(64));
    expect(intent.settlement_intent?.transaction_hash).toBe(releaseTx);
  });

  it("recovers a single original from a lost funding reply through delivery, review and release", async () => {
    const input = draft(),
      original = await reserve(input),
      id = original.terms.order_id;
    expect(original.status).toBe("funding_intent");
    expect((await reserve(input)).order_digest).toBe(original.order_digest);
    expect(() => journal.recordDelivery(id, delivery)).toThrow(
      "BULL_ORDER_NOT_DELIVERABLE",
    );
    journal.bindFundingTransaction(id, fundingTx);
    sql.db.close();
    reopen();
    expect(() => journal.bindFundingTransaction(id, evmHash("d"))).toThrow(
      "BULL_ORIGINAL_FUNDING_REQUIRED",
    );
    const pending = await journal.confirmFunding(id, async (terms, tx) => {
      expect(tx).toBe(fundingTx);
      expect(terms.amount_micro).toBe("25000000");
      return null;
    });
    expect(pending.status).toBe("funding_submitted");
    expect((await journal.confirmFunding(id, async () => lock)).status).toBe(
      "funded",
    );
    expect(() => journal.recordDelivery(id, delivery)).toThrow(
      "BULL_ORDER_NOT_DELIVERABLE",
    );
    sql.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY)");
    await expect(
      journal.admitWork(
        id,
        async () => null,
        () => id,
      ),
    ).rejects.toThrow("BULL_CURRENT_LOCK_REQUIRED");
    await expect(
      journal.admitWork(
        id,
        async () => {
          throw Error("externally released");
        },
        () => id,
      ),
    ).rejects.toThrow("externally released");
    expect(journal.read(id)?.job_id).toBeNull();
    await expect(
      journal.admitWork(
        id,
        async () => lock,
        () => {
          sql.exec("INSERT INTO jobs VALUES(?)", "other");
          return "other";
        },
      ),
    ).rejects.toThrow("BULL_ORIGINAL_JOB_REQUIRED");
    expect([...sql.exec("SELECT id FROM jobs")]).toEqual([]);
    const admission = await journal.admitWork(
      id,
      async () => lock,
      (terms) => {
        sql.exec("INSERT INTO jobs VALUES(?)", terms.order_id);
        return terms.order_id;
      },
    );
    sql.db.close();
    reopen();
    expect(
      (
        await journal.admitWork(
          id,
          async () => {
            throw Error("unneeded recheck");
          },
          () => {
            throw Error("duplicate");
          },
        )
      ).job_id,
    ).toBe(admission.job_id);
    expect([...sql.exec<{ id: string }>("SELECT id FROM jobs")]).toEqual([
      { id },
    ]);
    journal.recordDelivery(id, delivery);
    expect(() => journal.planSettlement(id, "release", releaseTx)).toThrow(
      "BULL_ACCEPTED_DELIVERY_REQUIRED",
    );
    journal.recordReview(id, review(original));
    const intent = journal.planSettlement(id, "release", releaseTx);
    expect(intent.settlement_intent?.review_receipt_id).toBe("verdict-1");
    sql.db.close();
    reopen();
    expect(() => journal.planSettlement(id, "release", evmHash("f"))).toThrow(
      "BULL_ORIGINAL_SETTLEMENT_REQUIRED",
    );
    expect((await journal.confirmSettlement(id, async () => null)).status).toBe(
      "settlement_intent",
    );
    expect(
      (
        await journal.confirmSettlement(id, async () =>
          terminal(original, "release"),
        )
      ).status,
    ).toBe("released");
    expect(
      (
        await journal.confirmSettlement(id, async () => {
          throw Error("unneeded");
        })
      ).status,
    ).toBe("released");
    expect(
      (await call(principal(seller), input.conversation_id)).terminal
        ?.transaction_hash,
    ).toBe(releaseTx);
  });

  it("exposes one exact approval digest to both installations without reserving funds", async () => {
    const input = draft();
    const preview = (id: string) =>
      call(
        principal(id),
        input.conversation_id,
        input,
        {},
        "/bull-order-terms",
      );
    const a = await preview(buyer),
      b = await preview(seller);
    expect(a).toEqual(b);
    expect(a.order_digest).toBe(hash(a.terms));
    expect(journal.read(input.draft_id)).toBeNull();
    const different = await call(
      principal(buyer),
      input.conversation_id,
      { ...input, max_gas_cost_wei: "9999" },
      {},
      "/bull-order-terms",
    );
    expect(a.terms.terms_hash).not.toBe(different.terms.terms_hash);
    expect((await reserve(input)).order_digest).toBe(a.order_digest);
  });

  it("resumes one reservation across MCP preview, request and read with live grant checks", async () => {
    const input = draft();
    const p = principal(buyer);
    let effective = p;
    const handlers = new Map<string, (args: unknown) => Promise<BullOrder>>();
    registerConversationTools<BullOrder>(
      (name, spec, handler) => {
        handlers.set(name, (args) => handler(spec.inputSchema.parse(args)));
      },
      (path, method, body) => {
        const match = /^\/conversations\/([^/]+)(\/bull-[a-z-]+)$/.exec(path)!;
        expect(method ?? "GET").toBe(body ? "POST" : "GET");
        return call(effective, match[1], body, {}, match[2]);
      },
      { fundedOrders: true, scopes: p.scopes },
    );
    const preview = await handlers.get("spawn_preview_bull_order_terms")!(
      input,
    );
    expect(journal.read(input.draft_id)).toBeNull();
    effective = { ...p, scopes: ["conversations:read", "conversations:write"] };
    await expect(
      handlers.get("spawn_reserve_bull_order")!(input),
    ).rejects.toThrow("EXTERNAL_SCOPE_REQUIRED");
    expect(journal.read(input.draft_id)).toBeNull();
    effective = p;
    const intent = await handlers.get("spawn_reserve_bull_order")!(input);
    expect(intent.status).toBe("funding_intent");
    expect(intent.order_digest).toBe(preview.order_digest);
    sql.db.close();
    reopen();
    expect(await handlers.get("spawn_reserve_bull_order")!(input)).toEqual(
      intent,
    );
    expect(
      await handlers.get("spawn_read_bull_order")!({
        conversation_id: input.conversation_id,
      }),
    ).toEqual(intent);
  });

  it("retains late lock evidence without admitting expired work", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    journal.bindFundingTransaction(id, fundingTx);
    const result = await journal.confirmFunding(id, async () => {
      now = order.terms.expires_at_seconds * 1000;
      return lock;
    });
    expect(result.status).toBe("funded_expired");
    expect(result.lock).toEqual(lock);
    await expect(
      journal.admitWork(
        id,
        async () => lock,
        () => id,
      ),
    ).rejects.toThrow();
    expect(journal.planSettlement(id, "refund", releaseTx).status).toBe(
      "settlement_intent",
    );
  });

  it("a later conversation edit invalidates an in-flight commercial approval", async () => {
    const input = draft();
    await expect(
      call(principal(buyer), input.conversation_id, input, {
        bullOrders: {
          approvals: async (_, terms) => {
            store.send(actor(seller), {
              conversation_id: input.conversation_id,
              idempotency_key: "changed",
              body: "Change the brief",
            });
            return approvals(terms);
          },
          reserve: (t, a) => journal.reserve(t, a),
          read: () => null,
        },
      }),
    ).rejects.toThrow("CONVERSATION_TRANSCRIPT_CHANGED");
    expect(journal.read(input.draft_id)).toBeNull();
  });

  it("only reconciles a finalized refund for the original principal and payer", async () => {
    const order = await funded(),
      id = order.terms.order_id;
    journal.recordDelivery(id, delivery);
    journal.recordReview(id, review(order, "reject"));
    expect(() => journal.planSettlement(id, "release", releaseTx)).toThrow(
      "BULL_ACCEPTED_DELIVERY_REQUIRED",
    );
    expect(() => journal.planSettlement(id, "refund", releaseTx)).toThrow(
      "BULL_REFUND_NOT_AVAILABLE",
    );
    now = order.terms.expires_at_seconds * 1000;
    journal.planSettlement(id, "refund", releaseTx);
    await expect(
      journal.confirmSettlement(id, async () => ({
        ...terminal(order, "refund"),
        recipient: wallet("2"),
      })),
    ).rejects.toThrow("BULL_TERMINAL_MISMATCH");
    sql.db.close();
    reopen();
    expect(journal.read(id)?.settlement_check).toBe("evidence_mismatch");
    expect(
      (
        await journal.confirmSettlement(id, async () =>
          terminal(order, "refund"),
        )
      ).status,
    ).toBe("refunded");
  });

  it("refuses stale approvals, scope revocation, changed fees, shared ownership, and wire-supplied proofs", async () => {
    const input = draft(),
      p = principal(buyer);
    await expect(
      call(
        { ...p, scopes: ["conversations:write"] },
        input.conversation_id,
        input,
      ),
    ).rejects.toThrow("EXTERNAL_SCOPE_REQUIRED");
    await expect(
      call(principal(seller), input.conversation_id, input),
    ).rejects.toThrow("BULL_HIRE_INITIATOR_REQUIRED");
    await expect(
      call(p, input.conversation_id, { ...input, approvals: {} }),
    ).rejects.toThrow();
    await expect(
      call(p, input.conversation_id, input, { bullOrders: undefined }),
    ).rejects.toThrow("NOT_FOUND");
    const mock = (edit: (a: BullOrder["approvals"]) => void) => ({
      approvals: async (_: ExternalPrincipal, t: BullFundedTerms) => {
        const signed = approvals(t);
        edit(signed);
        return signed;
      },
      reserve: (t: BullFundedTerms, signed: BullOrder["approvals"]) =>
        journal.reserve(t, signed),
      read: () => null,
    });
    await expect(
      call(p, input.conversation_id, input, {
        bullOrders: mock((a) => {
          a.seller.owner_id = p.owner_id;
        }),
      }),
    ).rejects.toThrow("BULL_DISTINCT_OWNERS_REQUIRED");
    await expect(
      call(p, input.conversation_id, input, {
        bullOrders: mock((a) => {
          a.seller.order_digest = hash("old");
        }),
      }),
    ).rejects.toThrow("BULL_ORDER_APPROVAL_MISMATCH");
    let epoch = 1;
    await expect(
      call(p, input.conversation_id, input, {
        authorize: async () => ({ ...p, grant_epoch: epoch }),
        bullOrders: mock(() => {
          epoch++;
        }),
      }),
    ).rejects.toThrow("CONVERSATION_INSTALLATION_CHANGED");
    expect(journal.read(input.draft_id)).toBeNull();
    await reserve(input);
    await expect(
      reserve({ ...input, max_gas_cost_wei: "30000" }),
    ).rejects.toThrow("BULL_ORDER_CONFLICT");
    await expect(
      call({ ...p, owner_id: "new-owner" }, input.conversation_id),
    ).rejects.toThrow("BULL_ORDER_NOT_FOUND");
  });

  it("refuses reused chain evidence, a changed delivery, and a related arbiter", async () => {
    const first = await funded(),
      id = first.terms.order_id;
    const second = await reserve(draft("next-seller"));
    expect(() =>
      journal.bindFundingTransaction(second.terms.order_id, fundingTx),
    ).toThrow();
    journal.bindFundingTransaction(second.terms.order_id, evmHash("d"));
    await expect(
      journal.confirmFunding(second.terms.order_id, async () => lock),
    ).rejects.toThrow("BULL_ORIGINAL_FUNDING_REQUIRED");
    await expect(
      journal.confirmFunding(second.terms.order_id, async () => ({
        ...lock,
        transaction_hash: evmHash("d"),
      })),
    ).rejects.toThrow();
    expect(journal.read(second.terms.order_id)?.lock).toBeNull();
    journal.recordDelivery(id, delivery);
    expect(() =>
      journal.recordReview(id, {
        ...review(first),
        owner_id: first.approvals.seller.owner_id,
      }),
    ).toThrow("BULL_ARBITER_APPROVAL_REQUIRED");
    journal.recordReview(id, review(first));
    journal.recordDelivery(id, {
      ...delivery,
      revision: 2,
      artifact_hash: hash("amended"),
    });
    sql.db.close();
    reopen();
    expect(journal.workHistory(id).map((entry) => entry.kind)).toEqual([
      "delivery",
      "review",
      "delivery",
    ]);
    expect(journal.workHistory(id)[1].receipt).toEqual(review(first));
    expect(() => journal.recordReview(id, review(first))).toThrow(
      "BULL_CURRENT_DELIVERY_REQUIRED",
    );
    expect(() => journal.planSettlement(id, "release", releaseTx)).toThrow(
      "BULL_ACCEPTED_DELIVERY_REQUIRED",
    );
  });

  it("reports a corrupt stored order as BULL_ORDER_CORRUPT", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    sql.db
      .prepare("UPDATE bull_funded_orders SET body=? WHERE order_id=?")
      .run("{broken", id);
    expect(() => journal.read(id)).toThrow(
      expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
    );
  });

  it("reports a corrupt stored work receipt as BULL_ORDER_CORRUPT", async () => {
    const order = await funded(),
      id = order.terms.order_id;
    journal.recordDelivery(id, delivery);
    sql.db
      .prepare(
        "UPDATE bull_order_work_receipts SET body=? WHERE order_id=?",
      )
      .run("{broken", id);
    expect(() => journal.workHistory(id)).toThrow(
      expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
    );
  });
  it("reports a valid-JSON wrong-shape stored order as BULL_ORDER_CORRUPT", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    for (const body of ["null", '"x"', "42", "true", "[]"]) {
      sql.db
        .prepare("UPDATE bull_funded_orders SET body=? WHERE order_id=?")
        .run(body, id);
      expect(() => journal.read(id)).toThrow(
        expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
      );
    }
  });

  it("reports a valid-JSON object-shaped wrong stored order as BULL_ORDER_CORRUPT", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    // decode() alone cannot catch these: they parse as objects, so without
    // the terms-shape check read() returned the husk and the Bull
    // settlement/attestation paths crashed with a raw TypeError on
    // order.terms.* instead of failing closed.
    for (const body of ["{}", '{"terms":null}', '{"terms":[]}']) {
      sql.db
        .prepare("UPDATE bull_funded_orders SET body=? WHERE order_id=?")
        .run(body, id);
      expect(() => journal.read(id)).toThrow(
        expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
      );
    }
  });

  it("reports a valid-JSON wrong-shape stored work receipt as BULL_ORDER_CORRUPT", async () => {
    const order = await funded(),
      id = order.terms.order_id;
    journal.recordDelivery(id, delivery);
    for (const body of ["null", '"x"', "42", "true", "[]"]) {
      sql.db
        .prepare("UPDATE bull_order_work_receipts SET body=? WHERE order_id=?")
        .run(body, id);
      expect(() => journal.workHistory(id)).toThrow(
        expect.objectContaining({ code: "BULL_ORDER_CORRUPT", status: 500 }),
      );
    }
  });

  it("maps malformed approvals, receipts, deliveries, reviews, and terminal evidence to DomainError and records evidence_mismatch", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    expect(() =>
      journal.reserve(order.terms, {
        ...order.approvals,
        buyer: { ...order.approvals.buyer, order_digest: "bad-digest" },
      }),
    ).toThrow(
      expect.objectContaining({
        code: "BULL_ORDER_APPROVAL_MISMATCH",
        status: 403,
      }),
    );

    journal.bindFundingTransaction(id, fundingTx);
    await expect(
      journal.confirmFunding(id, async () => ({
        ...lock,
        transaction_hash: "not-a-hash",
      })),
    ).rejects.toMatchObject({
      code: "BULL_ORIGINAL_FUNDING_REQUIRED",
      status: 409,
    });

    await journal.confirmFunding(id, async () => lock);
    await expect(
      journal.admitWork(
        id,
        async () => ({ ...lock, block_number: -1 }),
        () => id,
      ),
    ).rejects.toMatchObject({
      code: "BULL_CURRENT_LOCK_REQUIRED",
      status: 409,
    });

    await journal.admitWork(
      id,
      async () => lock,
      () => id,
    );
    expect(() =>
      journal.recordDelivery(id, { ...delivery, revision: 0 }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_EXTERNAL_REQUEST",
        status: 422,
      }),
    );

    journal.recordDelivery(id, delivery);
    expect(() =>
      journal.recordReview(id, {
        ...review(order),
        order_digest: "not-a-digest",
      }),
    ).toThrow(
      expect.objectContaining({
        code: "INVALID_EXTERNAL_REQUEST",
        status: 422,
      }),
    );

    journal.recordReview(id, review(order));
    journal.planSettlement(id, "release", releaseTx);
    await expect(
      journal.confirmSettlement(id, async () => ({
        ...terminal(order, "release"),
        transaction_hash: "not-a-hash",
      })),
    ).rejects.toMatchObject({
      code: "BULL_TERMINAL_MISMATCH",
      status: 409,
    });
    expect(journal.read(id)?.settlement_check).toBe("evidence_mismatch");
  });

  it("fails closed on non-positive, non-integer, or throwing clocks across order lifecycle checks", async () => {
    const order = await reserve(),
      id = order.terms.order_id;
    for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      now = badNow;
      expect(() => journal.bindFundingTransaction(id, fundingTx)).toThrow(
        expect.objectContaining({ code: "BULL_ORDER_EXPIRED", status: 409 }),
      );
    }
    const throwingJournal = new BullFundedOrderStore(
      sql,
      (fn) => sql.transaction(fn),
      () => {
        throw new Error("clock unavailable");
      },
    );
    expect(() => throwingJournal.bindFundingTransaction(id, fundingTx)).toThrow(
      expect.objectContaining({ code: "BULL_ORDER_EXPIRED", status: 409 }),
    );
  });

});
