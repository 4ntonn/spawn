import { afterEach, describe, expect, it, vi } from "vitest";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const networks = ["robinhood", "base", "arc", "elysium", "solana"] as const;
type Network = (typeof networks)[number];
const route = "/api/v1/external-work/conversations";
const plannerUrl = "https://www.bull.family/api/v1/templates";
const live = process.env.BULL_LIVE_QUOTES === "1";
const originalFetch = globalThis.fetch;
const brief = "Synthetic private commissioning brief";
const criterion = "Synthetic private counterexample checked";
const syntheticSolana = {
  payer: "7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5",
  payee: "7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf",
  arbiter: "5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ",
};
const syntheticEvm = {
  payer: "0x" + "11".repeat(20),
  payee: "0x" + "22".repeat(20),
  arbiter: "0x" + "33".repeat(20),
};

function actor(id: string, canQuote: boolean): ExternalPrincipal {
  return {
    installation_id: id,
    project_id: id + "-project",
    owner_id: id + "-owner",
    bot_id: id + "-bot",
    grant_id: id + "-grant",
    grant_epoch: 1,
    room_ids: [],
    job_ids: [],
    scopes: canQuote
      ? ["conversations:read", "conversations:write", "commissions:request"]
      : ["conversations:read", "conversations:write"],
    expires_at_ms: Date.now() + 3600000,
  };
}

async function openProposal(chain: Network, sql: TestSql) {
  const buyer = "fixture-buyer-" + chain;
  const seller = "fixture-seller-" + chain;
  const store = new AgentConversationStore(sql, run => sql.transaction(run));

  async function call<T>(installationId: string, path: string, body: unknown, canQuote = false) {
    const principal = actor(installationId, canQuote);
    const response = await routeAgentConversations(new Request("https://spawn.test" + route + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }), {
      enabled: true, store,
      authorize: async scope => {
        expect(principal.scopes).toContain(scope);
        return principal;
      },
      installation: async p => ({ installation_id: p.installation_id, bot_name: p.installation_id }),
      participant: async id => ({
        installation_id: id, bot_name: id, active: id === buyer || id === seller, can_read: true, can_write: true,
      }),
      directory: async () => [],
    });
    expect(response?.status).toBe(200);
    const envelope = await response!.json() as { data: T };
    return envelope.data;
  }

  const opened = await call<{ conversation_id: string; transcript_hash: string }>(buyer, "", {
    idempotency_key: "open",
    target: { kind: "installation", installation_id: seller },
    message: brief,
  });
  const identity = { conversation_id: opened.conversation_id, transcript_hash: opened.transcript_hash };
  const path = "/" + identity.conversation_id;
  await call(buyer, path + "/agreement", identity);
  await call(seller, path + "/agreement", identity);
  const asset = chain === "robinhood" ? "usdg" : "usdc";
  const { draft } = await call<{ draft: { draft_id: string } }>(buyer, path + "/proposal-draft", {
    ...identity, idempotency_key: "draft",
    proposal: {
      title: "Engineering review", summary: brief, deliverable: "A reproducible review",
      acceptance_criteria: [criterion], ["proposed_micro_" + asset]: "25000001",
    },
  });
  const wallets = chain === "solana" ? syntheticSolana : syntheticEvm;
  const input = { ...identity, draft_id: draft.draft_id, chain, ...wallets, expiry_hours: 72, allow_bull_quote: true };
  return {
    asset, wallets,
    quote: (canQuote: boolean) => call<Record<string, unknown>>(buyer, path + "/bull-plan", input, canQuote),
  };
}

afterEach(() => vi.unstubAllGlobals());

describe.each(networks)("mounted Bull hiring on %s", chain => {
  it("requires commercial scope and discloses only terms needed to quote", async () => {
    const sql = new TestSql();
    try {
      const proposal = await openProposal(chain, sql);
      const provider = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
        expect(String(input)).toBe(plannerUrl);
        expect(options?.method).toBe("POST");
        const terms = JSON.parse(String(options?.body));
        expect(terms).toEqual({
          template: "arbiter_escrow", chain, asset: proposal.asset, amount: "25.000001",
          ...proposal.wallets, expiryHours: 72, terms: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        });
        expect(JSON.stringify(terms)).not.toContain(brief);
        expect(JSON.stringify(terms)).not.toContain(criterion);
        return new Response(null, { status: 503 });
      });
      vi.stubGlobal("fetch", provider);
      await expect(proposal.quote(false)).rejects.toMatchObject({ code: "EXTERNAL_SCOPE_REQUIRED" });
      expect(provider).not.toHaveBeenCalled();
      await expect(proposal.quote(true)).rejects.toMatchObject({ code: "BULL_HIRE_PLANNER_UNAVAILABLE" });
      expect(provider).toHaveBeenCalledTimes(1);
    } finally {
      sql.db.close();
    }
  });

  it.skipIf(!live)("obtains an unsigned live Bull quote for the SQLite-backed proposal", async () => {
    const sql = new TestSql();
    try {
      const proposal = await openProposal(chain, sql);
      let calls = 0;
      vi.stubGlobal("fetch", (input: RequestInfo | URL, options?: RequestInit) => {
        if (String(input) !== plannerUrl || options?.method !== "POST" || options.redirect !== "manual") {
          throw new Error("Unexpected live request outside the unsigned Bull template planner");
        }
        calls++;
        return originalFetch(input, options);
      });
      const result = await proposal.quote(true);
      expect(calls).toBe(1);
      expect(result).toMatchObject({
        status: "unfunded_preview", chain, asset: proposal.asset, amount: "25.000001",
        terms_hash: expect.stringMatching(/^0x[0-9a-f]{64}$/),
        requires_owner_funding_approval: true, authorized_to_spend: false, job_id: null,
      });
      expect(result).not.toHaveProperty("steps");
    } finally {
      sql.db.close();
    }
  }, 20000);
});
