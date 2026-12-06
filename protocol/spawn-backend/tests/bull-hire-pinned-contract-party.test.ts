import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentConversationStore } from "../src/external-work/agent-conversations";
import { routeAgentConversations } from "../src/external-work/agent-conversation-http";
import {
  bullHireChains,
  bullHireInput,
  prepareBullHire,
} from "../src/external-work/bull-hire";
import type { ExternalPrincipal } from "../src/external-work/contracts";
import { TestSql } from "./sql";

const buyer = { installation_id: "buyer", bot_name: "Buyer", room_ids: [] };
const seller = { installation_id: "seller", bot_name: "Seller", room_ids: [] };
const wallets = {
  solana: {
    payer: "7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5",
    payee: "7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf",
    arbiter: "5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ",
  },
  evm: {
    payer: "0x" + "11".repeat(20),
    payee: "0x" + "22".repeat(20),
    arbiter: "0x" + "33".repeat(20),
  },
};
type Chain = keyof typeof bullHireChains;
const chains = Object.keys(bullHireChains) as Chain[];
const roles = ["payer", "payee", "arbiter"] as const;

function fixture(chain: Chain) {
  const sql = new TestSql();
  const store = new AgentConversationStore(sql, (fn) => sql.transaction(fn));
  const opened = store.open(
    buyer,
    {
      idempotency_key: "open",
      target: { kind: "installation", installation_id: seller.installation_id },
      message: "Review the pinned revision",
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
      title: "Review",
      summary: "One review",
      deliverable: "One report",
      acceptance_criteria: ["Reproduce the report"],
      ...(bullHireChains[chain].asset === "usdg"
        ? { proposed_micro_usdg: "25000000" }
        : { proposed_micro_usdc: "25000000" }),
    },
  });
  const input = bullHireInput.parse({
    ...identity,
    draft_id: conversation.draft!.draft_id,
    chain,
    ...(chain === "solana" ? wallets.solana : wallets.evm),
    expiry_hours: 72,
    allow_bull_quote: true,
  });
  return { sql, store, conversation, input };
}

afterEach(() => vi.unstubAllGlobals());

describe("a Bull hire party cannot be the pinned stablecoin or agreement deployment", () => {
  it.each(chains)("refuses either pinned %s address in every role", (chain) => {
    const f = fixture(chain);
    try {
      const pin = bullHireChains[chain];
      // The ordinary wallets still plan, so only the pinned identity is refused.
      expect(
        prepareBullHire(f.conversation, "buyer", f.input).request.chain,
      ).toBe(chain);
      for (const pinned of [pin.token, pin.agreement]) {
        const spellings =
          chain === "solana"
            ? [pinned]
            : [pinned, "0x" + pinned.slice(2).toUpperCase()];
        for (const address of spellings) {
          for (const role of roles) {
            expect(() =>
              prepareBullHire(f.conversation, "buyer", {
                ...f.input,
                [role]: address,
              }),
            ).toThrow(
              expect.objectContaining({
                code: "BULL_HIRE_INVALID_WALLET",
                status: 422,
              }),
            );
          }
        }
      }
    } finally {
      f.sql.db.close();
    }
  });

  it("answers the plan route with 422 before any request reaches Bull", async () => {
    const f = fixture("base");
    try {
      const outbound = vi.fn();
      vi.stubGlobal("fetch", outbound);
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
      for (const payee of [
        bullHireChains.base.token,
        bullHireChains.base.agreement,
      ]) {
        await expect(
          routeAgentConversations(
            new Request(
              "https://spawn.test/api/v1/external-work/conversations/" +
                f.input.conversation_id +
                "/bull-plan",
              {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ ...f.input, payee }),
              },
            ),
            {
              store: f.store,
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
            },
          ),
        ).rejects.toMatchObject({
          code: "BULL_HIRE_INVALID_WALLET",
          status: 422,
        });
      }
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      f.sql.db.close();
    }
  });
});
