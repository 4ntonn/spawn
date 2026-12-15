import { describe, expect, it } from "vitest";
import { bullTermsHash, readBullHireQuote } from "../src/external-work/bull-hire";

const payer = "7A8HnwmHkoZEKk6oyhgWL2jV2SYaCULDVdZh2pEu3gU5";
const plan = {
  request: {
    chain: "solana",
    asset: "usdc",
    amount: "25.000001",
    payer,
    payee: "7daDb4YfFuXyZLL5rMDzDD9nG4qhwAw4uBV7U7TzmGaf",
    arbiter: "5mBAEP5bbX7xzbea17EohRUkq7f8Sw7caXwwpHLT46vZ",
    expiryHours: 72,
    terms: "commitment",
  },
  micro: "25000001",
} as Parameters<typeof readBullHireQuote>[0];

function quote(quoteExpiresAt: number) {
  const now = Math.floor(Date.now() / 1000);
  const chainId = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  return {
    chainId,
    agreement: "6uhj2rB3axeVpHrF4vye1o8nrPkCHHUKNL8HazqDVWvf",
    asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    cluster: "mainnet-beta",
    amountRaw: "25000001",
    termsHash: bullTermsHash("solana", "commitment"),
    feeUsd: 0.13,
    quoteExpiresAt,
    expiresAt: now + 72 * 3600,
    steps: [
      {
        name: "createAgreement",
        transaction: { chainId, from: payer, feePayer: payer },
      },
    ],
  };
}

describe("Bull hire quote expiry", () => {
  it("refuses a quote that stays valid after the agreement expires", async () => {
    const read = (async () =>
      Response.json(quote(Math.floor(Date.now() / 1000) + 73 * 3600))) as typeof fetch;
    await expect(readBullHireQuote(plan, read)).rejects.toMatchObject({
      code: "BULL_HIRE_QUOTE_MISMATCH",
    });
    const valid = (async () =>
      Response.json(
        quote(Math.floor(Date.now() / 1000) + 600),
      )) as typeof fetch;
    await expect(readBullHireQuote(plan, valid)).resolves.toMatchObject({
      status: "unfunded_preview",
    });
  });
});
