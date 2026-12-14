import { describe, expect, it, vi } from "vitest";
import { hash } from "../src/common";
import { readBullCapabilities } from "../src/external-work/bull-capabilities";
import { bullTermsHash, readBullHireQuote } from "../src/external-work/bull-hire";
import { readBullHireObservation } from "../src/external-work/bull-hiring-evidence";

// The Bull readers decode the provider body as UTF-8 JSON and trust it for
// chain qualification, quote terms and agreement state, so a reply that is
// not declared JSON (an HTML error page, a non-UTF-8 charset, a malformed
// parameter) must refuse instead of being read as provider data, like the
// Circle and CIMD provider readers.
const badTypes = [
  "text/html",
  "application/json; charset=utf-16",
  "application/json;; charset=utf-16",
  "application/json; charset=utf-8; charset=utf-8",
];
// Empty parameter positions are valid (RFC 9110 section 5.6.6:
// parameters = *( OWS ";" OWS [ parameter ] )), so these spellings of an
// honest JSON reply must be accepted; the nonempty parameters around the
// empty slot are still validated (see the charset=utf-16 case above).
const goodTypes = [
  "application/json; charset=utf-8",
  "application/json;; charset=utf-8",
  "application/json; charset=utf-8;",
];
const declared = (payload: unknown, contentType: string) =>
  new Response(JSON.stringify(payload), {
    headers: { "content-type": contentType },
  });

const registry = {
  chains: [],
  supportedChains: [],
  connectivity: { chains: [], crossChain: [] },
};
const catalogReplies: Record<string, unknown> = {
  "/api/v1": registry,
  "/api/v1/project-tokens": { blocks: [], tokens: [] },
  "/api/x402/supported": { kinds: [] },
  "/api/v1/token-trade/plan": { kinds: [], chains: [] },
};

const solana = {
  payer: "7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5",
  payee: "7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf",
  arbiter: "5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ",
};
const quotePlan = {
  request: {
    template: "arbiter_escrow" as const,
    chain: "solana" as const,
    asset: "usdc" as const,
    amount: "25.000001",
    expiryHours: 72,
    ...solana,
    terms: "synthetic terms",
  },
  micro: "25000001",
};
function quote() {
  const now = Math.floor(Date.now() / 1000);
  const chainId = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  return {
    chainId,
    agreement: "6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    cluster: "mainnet-beta",
    amountRaw: "25000001",
    termsHash: "0x" + hash(quotePlan.request.terms).slice(7),
    feeUsd: 0.13,
    quoteExpiresAt: now + 600,
    expiresAt: now + 72 * 3600,
    steps: [
      {
        name: "createAgreement",
        transaction: { chainId, from: solana.payer, feePayer: solana.payer },
      },
    ],
  };
}

const observed = {
  id: 5,
  chain: "Arc",
  agreement: "0x502035b1d7951e7827aDD7e7FCbfCbbafa3f77cA",
  contract: "0x502035b1d7951e7827aDD7e7FCbfCbbafa3f77cA",
  status: "released",
  payer: "0x8609e695Ba26Ab29cEbB670341f7494872814955",
  payee: "0x7403782C017451a4572B6F2CB9eE62c612Ced568",
  asset: "0x3600000000000000000000000000000000000000",
  amount: "1.9",
  expiresAt: 1796166109,
  conditions: [
    {
      index: 0,
      type: "attest",
      met: true,
      target: "0x183E754e8478D17a865D5bACAa815cDb02dD3A50",
    },
  ],
};
const observationPlan = {
  request: {
    template: "arbiter_escrow" as const,
    chain: "arc" as const,
    asset: "usdc" as const,
    amount: "1.9",
    expiryHours: 72,
    payer: observed.payer.toLowerCase(),
    payee: observed.payee.toLowerCase(),
    arbiter: observed.conditions[0].target.toLowerCase(),
    terms: "synthetic native draft",
  },
  micro: "1900000",
};
const matches = {
  ...observed,
  termsHash: bullTermsHash("arc", observationPlan.request.terms),
};

describe("Bull provider reply Content-Type", () => {
  it("refuses a catalog reply that is not declared JSON", async () => {
    for (const contentType of badTypes) {
      const read: typeof fetch = async (input) => {
        const url = new URL(String(input));
        return declared(catalogReplies[url.pathname + url.search], contentType);
      };
      await expect(readBullCapabilities(read)).rejects.toMatchObject({
        code: "BULL_CAPABILITIES_UNAVAILABLE",
        status: 502,
      });
    }
    for (const contentType of goodTypes) {
      const honest: typeof fetch = async (input) => {
        const url = new URL(String(input));
        return declared(
          catalogReplies[url.pathname + url.search],
          contentType,
        );
      };
      await expect(readBullCapabilities(honest)).resolves.toMatchObject({
        chains: [],
      });
    }
  });

  it("refuses a hire quote that is not declared JSON", async () => {
    for (const contentType of badTypes) {
      const read = vi.fn(async () => declared(quote(), contentType));
      await expect(readBullHireQuote(quotePlan, read)).rejects.toMatchObject({
        code: "BULL_HIRE_PLANNER_UNAVAILABLE",
        status: 502,
      });
    }
    for (const contentType of goodTypes) {
      const honest = vi.fn(async () => declared(quote(), contentType));
      await expect(readBullHireQuote(quotePlan, honest)).resolves.toBeTruthy();
    }
  });

  it("refuses an agreement observation that is not declared JSON", async () => {
    for (const contentType of badTypes) {
      const read = vi.fn(async () => declared(matches, contentType));
      await expect(
        readBullHireObservation(observationPlan, "5", read),
      ).rejects.toMatchObject({
        code: "BULL_HIRE_OBSERVATION_UNAVAILABLE",
        status: 502,
      });
    }
    for (const contentType of goodTypes) {
      const honest = vi.fn(async () => declared(matches, contentType));
      await expect(
        readBullHireObservation(observationPlan, "5", honest),
      ).resolves.toMatchObject({ observation: "provider_terms_match" });
    }
  });
});
