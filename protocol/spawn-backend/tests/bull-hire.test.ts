import { describe, afterEach, it, expect, vi } from "vitest";
import { hash } from "../src/common";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { bullHireInput, prepareBullHire } from "../src/external-work/bull-hire";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";
import { BullProviderRateGate, bullProviderFetch } from "../src/external-work/bull-provider-rate";

const buyer = { installation_id: "buyer", bot_name: "Buyer", room_ids: [] };
const seller = { installation_id: "seller", bot_name: "Seller", room_ids: [] };
const solana = {
  payer: "7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5",
  payee: "7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf",
  arbiter: "5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ",
};
const evm = {
  payer: "0x" + "11".repeat(20),
  payee: "0x" + "22".repeat(20),
  arbiter: "0x" + "33".repeat(20),
};

function fixture(
  price: Record<string, string> = { proposed_micro_usdc: "25000001" },
) {
  const sql = new TestSql();
  const store = new AgentConversationStore(sql, (fn) => sql.transaction(fn));
  const opened = store.open(
    buyer,
    {
      idempotency_key: "open",
      target: { kind: "installation", installation_id: seller.installation_id },
      message: "Keep this private",
    },
    {
      participant: { ...seller, active: true, can_read: true, can_write: true },
    },
  );
  const identity = {
    conversation_id: opened.conversation_id,
    transcript_hash: opened.transcript_hash,
  };
  store.agree(buyer, identity);
  store.agree(seller, identity);
  const conversation = store.draft(buyer, {
    ...identity,
    idempotency_key: "draft",
    proposal: {
      title: "Brief",
      summary: "Private research",
      deliverable: "Private memo",
      acceptance_criteria: ["Private acceptance criteria"],
      ...price,
    },
  });
  const input = bullHireInput.parse({
    ...identity,
    draft_id: conversation.draft!.draft_id,
    chain: "solana",
    ...solana,
    expiry_hours: 72,
    allow_bull_quote: true,
  });
  const principal = {
    ...buyer,
    owner_id: "owner",
    project_id: "project",
    bot_id: "bot",
    grant_id: "grant",
    grant_epoch: 1,
    expires_at_ms: 2000000000000,
    scopes: ["conversations:write", "commissions:request"],
    room_ids: [],
    job_ids: [],
  } as ExternalPrincipal;
  const ports: Parameters<typeof routeAgentConversations>[1] = {
    store,
    enabled: true,
    authorize: async () => principal,
    installation: async () => buyer,
    directory: async () => [],
    participant: async () => ({
      ...seller,
      active: true,
      can_read: true,
      can_write: true,
    }),
  };
  const route = (overrides = {}, operation = "bull-plan") =>
    routeAgentConversations(
      new Request(
        "https://spawn.test/api/v1/external-work/conversations/" +
          identity.conversation_id +
          "/" +
          operation,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...input, ...overrides }),
        },
      ),
      ports,
    );
  return { store, conversation, input, principal, ports, route };
}
function provider(input: string, init?: RequestInit) {
  expect(input).toBe("https://www.bull.family/api/v1/templates");
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("manual");
  expect(JSON.stringify(init)).not.toContain("Private");
  const request = JSON.parse(String(init?.body));
  expect(Object.keys(request).sort()).toEqual(
    [
      "amount",
      "arbiter",
      "asset",
      "chain",
      "expiryHours",
      "payee",
      "payer",
      "template",
      "terms",
    ].sort(),
  );
  expect(request.amount).toBe("25.000001");
  const now = Math.floor(Date.now() / 1000),
    chainId = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  return {
    chainId,
    agreement: "6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    cluster: "mainnet-beta",
    amountRaw: "25000001",
    termsHash: "0x" + hash(request.terms).slice(7),
    feeUsd: 0.13,
    quoteExpiresAt: now + 600,
    expiresAt: now + 72 * 3600,
    steps: [
      {
        name: "createAgreement",
        transaction: {
          chainId,
          from: solana.payer,
          feePayer: solana.payer,
          private_tx_data: "discard me",
        },
      },
    ],
  };
}

afterEach(() => vi.unstubAllGlobals());
describe("Bull hire planning through authenticated conversation HTTP", () => {
  it("derives original draft price, discloses only commitments and discards all instructions", async () => {
    const f = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => Response.json(provider(url, init))),
    );
    const res = await f.route();
    const json = (await res!.json()) as { data: Record<string, unknown> };
    expect(json.data).toMatchObject({
      status: "unfunded_preview",
      authorized_to_spend: false,
      job_id: null,
      amount: "25.000001",
      asset: "usdc",
    });
    expect(JSON.stringify(json)).not.toContain("discard me");
    expect(f.store.read(buyer, f.input.conversation_id).draft).toEqual(
      f.conversation.draft,
    );
  });
  it("shares a durable host provider gate across authenticated planning calls", async () => {
    const a = fixture(), b = fixture(), sql = new TestSql();
    const gate = new BullProviderRateGate(sql, (fn) => sql.transaction(fn));
    const send = vi.fn(async (url: string, init?: RequestInit) => Response.json(provider(url, init)));
    a.ports.bullProviderFetch = bullProviderFetch(gate, () => 100, send as typeof fetch);
    b.ports.bullProviderFetch = bullProviderFetch(gate, () => 100, send as typeof fetch);
    expect((await a.route())?.status).toBe(200);
    await expect(b.route()).rejects.toMatchObject({ code: "BULL_PROVIDER_RATE_LIMITED", status: 429, envelope: { details: { retry_at_ms: 120101 } } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(b.store.read(buyer, b.input.conversation_id).draft).toEqual(b.conversation.draft);
  });
  it("uses a trusted room-bound planner transport and rejects revocation during resolution", async () => {
    const a = fixture(), sql = new TestSql();
    const gate = new BullProviderRateGate(sql, (fn) => sql.transaction(fn), { maxWaitingRooms: 10, demandTtlMs: 600000, claimWindowMs: 5000 });
    const send = vi.fn(async (url: string, init?: RequestInit) => Response.json(provider(url, init)));
    try {
      let now = 0;
      a.ports.bullPlannerFetch = async (principal, original) => {
        expect(principal.installation_id).toBe(buyer.installation_id);
        expect(original.draftId).toBe(a.input.draft_id);
        expect(original.terms).toBe(prepareBullHire(a.conversation, buyer.installation_id, a.input).request.terms);
        return bullProviderFetch(gate, () => now, send as typeof fetch, "canonical-room");
      };
      expect((await a.route())?.status).toBe(200);
      await expect(a.route()).rejects.toMatchObject({ code: "BULL_PROVIDER_RATE_LIMITED", envelope: { details: { retry_at_ms: 120001, reason: "cooldown" } } });
      now = 120001;
      a.ports.bullPlannerFetch = async () => {
        a.ports.authorize = async () => ({ ...a.principal, grant_epoch: a.principal.grant_epoch + 1 });
        return bullProviderFetch(gate, () => now, send as typeof fetch, "canonical-room");
      };
      await expect(a.route()).rejects.toMatchObject({ code: "CONVERSATION_INSTALLATION_CHANGED" });
      expect(send).toHaveBeenCalledTimes(1);
    } finally { sql.db.close(); }
  });
  it("requires disclosure opt-in, initiator, two current agreements and the pinned unfunded draft", async () => {
    const f = fixture(),
      outbound = vi.fn();
    vi.stubGlobal("fetch", outbound);
    await expect(f.route({ allow_bull_quote: false })).rejects.toThrow();
    await expect(f.route({ draft_id: "other" })).rejects.toMatchObject({
      code: "BULL_HIRE_UNFUNDED_DRAFT_REQUIRED",
    });
    await expect(f.route({ amount: "1" })).rejects.toThrow();
    expect(() => prepareBullHire(f.conversation, "seller", f.input)).toThrow(
      "BULL_HIRE_INITIATOR_REQUIRED",
    );
    expect(() =>
      prepareBullHire(
        { ...f.conversation, agreements: [f.conversation.agreements[0]] },
        "buyer",
        f.input,
      ),
    ).toThrow("BULL_HIRE_COUNTERPARTY_REQUIRED");
    await expect(f.route({ payee: solana.payer })).rejects.toThrow(
      "BULL_HIRE_DISTINCT_WALLETS_REQUIRED",
    );
    expect(outbound).not.toHaveBeenCalled();
  });
  it("observes a supplied agreement through a GET without recording funding", async () => {
    const f = fixture();
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe(
        "https://www.bull.family/api/v1/agreements/1?chain=base",
      );
      expect(init.method).toBe("GET");
      expect(init.body).toBeUndefined();
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    const before = f.store.read(buyer, f.input.conversation_id);
    const res = await f.route(
      { ...evm, chain: "base", agreement_id: "1" },
      "bull-observation",
    );
    expect(await res?.json()).toMatchObject({
      data: {
        observation: "unavailable_at_provider",
        authorized_to_spend: false,
        independent_finality_verified: false,
        native_funding_verified: false,
      },
    });
    expect(f.store.read(buyer, f.input.conversation_id)).toEqual(before);
    f.principal.scopes = ["conversations:write"];
    await expect(
      f.route({ ...evm, chain: "base", agreement_id: "1" }, "bull-observation"),
    ).rejects.toThrow("EXTERNAL_SCOPE_REQUIRED");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects a conversation-only grant before contacting Bull", async () => {
    const f = fixture(),
      outbound = vi.fn();
    vi.stubGlobal("fetch", outbound);
    f.principal.scopes = ["conversations:write"];
    await expect(f.route()).rejects.toMatchObject({
      code: "EXTERNAL_SCOPE_REQUIRED",
    });
    expect(outbound).not.toHaveBeenCalled();
  });
  it("retains the denomination across all five agreement chains", () => {
    const f = fixture(),
      usd = fixture({ proposed_micro_usdg: "25000001" });
    for (const chain of ["base", "elysium", "arc"] as const) {
      const plan = prepareBullHire(f.conversation, "buyer", {
        ...f.input,
        chain,
        ...evm,
      });
      expect(plan.request).toMatchObject({
        chain,
        asset: "usdc",
        amount: "25.000001",
      });
    }
    expect(() =>
      prepareBullHire(f.conversation, "buyer", {
        ...f.input,
        chain: "robinhood",
        ...evm,
      }),
    ).toThrow("BULL_HIRE_DRAFT_CURRENCY_REQUIRED");
    expect(
      prepareBullHire(usd.conversation, "buyer", {
        ...usd.input,
        chain: "robinhood",
        ...evm,
      }).request.asset,
    ).toBe("usdg");
    expect(() => prepareBullHire(usd.conversation, "buyer", usd.input)).toThrow(
      "BULL_HIRE_DRAFT_CURRENCY_REQUIRED",
    );
    expect(() =>
      fixture({ proposed_micro_usdc: "1", proposed_micro_usdg: "1" }),
    ).toThrow();
  });
  it("rejects a different amount or stale quote in the provider response", async () => {
    const f = fixture();
    for (const patch of [
      { amountRaw: "1" },
      { quoteExpiresAt: 1 },
      // Regression coverage: past the safe-integer range the expiry
      // cannot name an exact second. The locked Zod .int() already
      // refuses it; pin that so a schema change cannot silently
      // present the quote as valid until an unrepresentable time.
      { quoteExpiresAt: Number.MAX_SAFE_INTEGER + 1 },
      { termsHash: "changed" },
      { agreement: "changed" },
    ]) {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url, init) =>
          Response.json({ ...provider(url, init), ...patch }),
        ),
      );
      await expect(f.route()).rejects.toThrow("BULL_HIRE_QUOTE_MISMATCH");
    }
  });
  it("refuses a quote whose feeUsd is not finite", async () => {
    const f = fixture();
    // Regression coverage: JSON text 1e999 decodes to Infinity, which
    // would serialize back as fee_usd: null in the preview. The reply
    // is decoded by parseCommissioningJson, whose number check already
    // refuses non-finite values before quoteSchema sees them; pin that
    // refusal so the fee can never reach the preview non-finite.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const quote = provider(url, init);
        return new Response(
          JSON.stringify(quote).replace('"feeUsd":0.13', '"feeUsd":1e999'),
          { headers: { "content-type": "application/json" } },
        );
      }),
    );
    await expect(f.route()).rejects.toThrow(
      "BULL_HIRE_PLANNER_UNAVAILABLE",
    );
  });
  it("refuses a quote carrying two amountRaw values", async () => {
    const f = fixture();
    // JSON.parse keeps only the last duplicate, so the wrong first
    // amountRaw would be silently discarded and the quote checked as
    // the second value; a reader that keeps the first sees different
    // quote terms than the ones checked against the plan.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        const quote = provider(url, init);
        return new Response(
          '{"amountRaw":"1",' + JSON.stringify(quote).slice(1),
          { headers: { "content-type": "application/json" } },
        );
      }),
    );
    await expect(f.route()).rejects.toThrow(
      "BULL_HIRE_PLANNER_UNAVAILABLE",
    );
  });
  it("rechecks the transcript and scope after the remote round trip", async () => {
    const f = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        f.store.send(seller, {
          conversation_id: f.input.conversation_id,
          idempotency_key: "later",
          body: "Change request",
        });
        return Response.json(provider(url, init));
      }),
    );
    await expect(f.route()).rejects.toThrow("CONVERSATION_TRANSCRIPT_CHANGED");
    const other = fixture();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, init) => {
        other.ports.authorize = async () => ({
          ...other.principal,
          grant_epoch: 2,
        });
        return Response.json(provider(url, init));
      }),
    );
    await expect(other.route()).rejects.toThrow(
      "CONVERSATION_INSTALLATION_CHANGED",
    );
  });
});
