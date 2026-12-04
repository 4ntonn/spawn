import { describe, expect, it } from "vitest";
import { hash } from "../src/common";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { prepareBaseBullBuyerTransaction } from "../src/external-work/bull-base-signed";
import {
  BullFundedOrderStore,
  bullFundingInput,
  bullOrderQuoteInput,
  type BullFundedTerms,
} from "../src/external-work/bull-funded-order";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const now = 1_800_000_000_000;
const wallet = (n: string) => "0x" + n.repeat(40);
const actor = (id: string) => ({
  installation_id: id,
  bot_name: id,
  room_ids: [],
});
const buyer: ExternalPrincipal = {
  ...actor("buyer"),
  owner_id: "buyer-owner",
  project_id: "buyer-project",
  bot_id: "buyer-bot",
  grant_id: "buyer-grant",
  grant_epoch: 1,
  job_ids: [],
  expires_at_ms: 4e12,
  scopes: ["conversations:read", "conversations:write", "commissions:request"],
};
const uint256Max = ((1n << 256n) - 1n).toString();
const overflow = (1n << 256n).toString();

function setup() {
  const sql = new TestSql();
  const tx = <T>(fn: () => T) => sql.transaction(fn);
  const store = new AgentConversationStore(sql, tx, () => now);
  const journal = new BullFundedOrderStore(sql, tx, () => now);
  const opened = store.open(
    actor("buyer"),
    {
      target: { kind: "installation", installation_id: "seller" },
      idempotency_key: "open",
      message: "Check this source revision",
    },
    {
      participant: {
        ...actor("seller"),
        active: true,
        can_read: true,
        can_write: true,
      },
    },
  );
  const ids = {
    conversation_id: opened.conversation_id,
    transcript_hash: opened.transcript_hash,
  };
  store.agree(actor("buyer"), ids);
  store.agree(actor("seller"), ids);
  const drafted = store.draft(actor("buyer"), {
    ...ids,
    idempotency_key: "draft",
    proposal: {
      title: "Compatibility review",
      summary: "Review pinned source",
      deliverable: "One report",
      acceptance_criteria: ["Reproduce output"],
      proposed_micro_usdc: "25000000",
    },
  });
  const input = {
    ...ids,
    draft_id: drafted.draft!.draft_id,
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
  const approve = (terms: BullFundedTerms) => {
    const signed = (role: "buyer" | "seller") => ({
      role,
      owner_id: role + "-owner",
      installation_id: role,
      wallet: role === "buyer" ? terms.payer : terms.payee,
      receipt_id: "approval-" + role,
      order_digest: hash(terms),
    });
    return { buyer: signed("buyer"), seller: signed("seller") };
  };
  const post = async (suffix: string, body: unknown) => {
    const response = await routeAgentConversations(
      new Request(
        "https://spawn.test/api/v1/external-work/conversations/" +
          ids.conversation_id +
          suffix,
        {
          method: "POST",
          body: JSON.stringify(body),
          headers: { "content-type": "application/json" },
        },
      ),
      {
        store,
        enabled: true,
        authorize: async () => buyer,
        installation: async (value) => actor(value.installation_id),
        participant: async (value) => ({
          ...actor(value),
          active: true,
          can_read: true,
          can_write: true,
        }),
        directory: async () => [],
        bullOrders: {
          approvals: async (_, terms) => approve(terms),
          reserve: (terms, signed) => journal.reserve(terms, signed),
          read: (id) => journal.read(id),
        },
      },
    );
    return ((await response!.json()) as { data: any }).data;
  };
  return { sql, journal, input, post };
}

describe("Base Bull funding ceilings stay inside uint256", () => {
  it.each(["max_protocol_fee_wei", "max_gas_cost_wei"] as const)(
    "refuses a %s the Base signer can never encode before any approval digest or reservation",
    async (field) => {
      const { sql, journal, input, post } = setup();
      try {
        for (const value of [overflow, "9".repeat(78), "abc", "1.5", "1e3", "0x10", "-1", " 1", ""]) {
          const body = { ...input, [field]: value };
          expect(bullFundingInput.safeParse(body).success).toBe(false);
          const { expires_at_seconds: _expiry, ...quote } = body;
          expect(bullOrderQuoteInput.safeParse(quote).success).toBe(false);
          await expect(post("/bull-order-terms", body)).rejects.toMatchObject({
            code: "INVALID_EXTERNAL_REQUEST",
            status: 422,
          });
          await expect(
            post("/bull-funding-intent", body),
          ).rejects.toMatchObject({
            code: "INVALID_EXTERNAL_REQUEST",
            status: 422,
          });
          expect(journal.read(input.draft_id)).toBeNull();
        }
      } finally {
        sql.db.close();
      }
    },
  );

  it("keeps the largest uint256 ceiling reservable and inside the signer's own bound", async () => {
    const { sql, journal, input, post } = setup();
    try {
      const body = {
        ...input,
        max_protocol_fee_wei: uint256Max,
        max_gas_cost_wei: uint256Max,
      };
      expect(bullFundingInput.safeParse(body).success).toBe(true);
      const preview = await post("/bull-order-terms", body);
      expect(preview.status).toBe("approval_required");
      const order = await post("/bull-funding-intent", body);
      expect(order.status).toBe("funding_intent");
      expect(journal.read(input.draft_id)?.terms.max_gas_cost_wei).toBe(
        uint256Max,
      );
      // The signer reaches its quote check, so the ceilings themselves passed.
      const stale = { fee_wei: "0", expires_at_seconds: 1, signature: "0x" };
      expect(() =>
        prepareBaseBullBuyerTransaction(
          { ...order.terms, max_gas_cost_wei: overflow },
          "approve",
          {
            nonce: 0,
            gas_limit: "21000",
            max_fee_per_gas_wei: "1",
            max_priority_fee_per_gas_wei: "1",
          },
          stale,
          "0x" + "4".repeat(40),
          now / 1000,
        ),
      ).toThrow("BULL_BASE_SIGNING_MISMATCH");
    } finally {
      sql.db.close();
    }
  });
});
