import { describe, expect, it, vi } from "vitest";
import { bullTermsHash } from "../src/external-work/bull-hire";
import { readBullHireObservation } from "../src/external-work/bull-hiring-evidence";

// Public /api/v1/agreements/5?chain=arc, read on 2026-12-02. All values checked
// by the parser retain their observed wire representation, including whole units.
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
  termsHash:
    "0x1616a4dcfbbc104fd714cc0c9dc7ab56b4672bad23dd41bdfe95073ab2fe3bb9",
  conditions: [
    {
      index: 0,
      type: "attest",
      met: true,
      target: "0x183E754e8478D17a865D5bACAa815cDb02dD3A50",
    },
  ],
};
const request = {
  template: "arbiter_escrow",
  chain: "arc",
  asset: "usdc",
  amount: "1.9",
  expiryHours: 72,
  payer: observed.payer.toLowerCase(),
  payee: observed.payee.toLowerCase(),
  arbiter: observed.conditions[0].target.toLowerCase(),
  terms: "synthetic native draft",
} as const;
const plan = { request, micro: "1900000" };
const matches = { ...observed, termsHash: bullTermsHash("arc", request.terms) };
const reply = (payload: unknown) => vi.fn(async () => Response.json(payload));
describe("Bull agreement observation", () => {
  it("separates a provider state match from native funding, transaction authority and canonical ownership", async () => {
    const read = reply({
      ...matches,
      refundTransaction: { data: "private-bytes" },
      releaseTransaction: { data: "private-bytes" },
    });
    const view = await readBullHireObservation(plan, "5", read);
    expect(read).toHaveBeenCalledWith(
      "https://www.bull.family/api/v1/agreements/5?chain=arc",
      expect.objectContaining({ method: "GET", redirect: "manual" }),
    );
    expect(view).toMatchObject({
      observation: "provider_terms_match",
      reference_source: "caller_supplied",
      provider_status: "released",
      native_funding_verified: false,
      independent_finality_verified: false,
      authorized_to_spend: false,
    });
    expect(JSON.stringify(view)).not.toContain("private-bytes");
  });
  it("refuses an unrelated real record and substituted terms, asset, units, roles, contract, chain or id", async () => {
    for (const raw of [
      observed,
      { ...matches, amount: "1.91" },
      { ...matches, asset: observed.payer },
      { ...matches, payer: observed.payee },
      { ...matches, payee: observed.payer },
      { ...matches, agreement: observed.payer },
      { ...matches, contract: observed.payer },
      { ...matches, chain: "Base" },
      { ...matches, id: 6 },
      {
        ...matches,
        conditions: [{ ...observed.conditions[0], target: observed.payer }],
      },
      {
        ...matches,
        conditions: [{ ...observed.conditions[0], type: "unless" }],
      },
      {
        ...matches,
        conditions: [...observed.conditions, ...observed.conditions],
      },
    ]) {
      const view = await readBullHireObservation(plan, "5", reply(raw));
      expect(view.observation).toBe("terms_mismatch");
      expect(view).not.toHaveProperty("provider_status");
    }
  });
  it("refuses an agreement expiring later than the agreed expiry duration allows", async () => {
    const now = Math.floor(Date.now() / 1000);
    // Created at or before now with the agreed 72h duration, an agreement
    // cannot expire beyond now + 72h (60s tolerance, as in the quote
    // reader); a year-long escrow under the same terms hash is a
    // different term, not a match.
    const overstretched = await readBullHireObservation(
      plan,
      "5",
      reply({ ...matches, expiresAt: now + 365 * 24 * 3600 }),
    );
    expect(overstretched.observation).toBe("terms_mismatch");
    expect(overstretched).not.toHaveProperty("provider_status");
    const within = await readBullHireObservation(
      plan,
      "5",
      reply({ ...matches, expiresAt: now + 72 * 3600 }),
    );
    expect(within.observation).toBe("provider_terms_match");
  });
  it("reports insufficient or unavailable evidence and rejects an unsafe id before fetching", async () => {
    expect(
      (
        await readBullHireObservation(
          plan,
          "5",
          reply({ ...matches, conditions: undefined }),
        )
      ).observation,
    ).toBe("insufficient_evidence");
    const missing = vi.fn(async () => new Response(null, { status: 404 }));
    expect(
      (await readBullHireObservation(plan, "5", missing)).observation,
    ).toBe("unavailable_at_provider");
    await expect(
      readBullHireObservation(plan, "../jobs", missing),
    ).rejects.toThrow();
    expect(missing).toHaveBeenCalledTimes(1);
    const sol = { ...plan, request: { ...request, chain: "solana" as const } };
    expect(
      (
        await readBullHireObservation(
          sol,
          "7VGbX5SUaGNnJJ63RD2gjX9u1UFicnJMk7FaebSJ4HfD",
          reply(matches),
        )
      ).observation,
    ).toBe("insufficient_evidence");
    });

  it("rejects duplicate keys in provider agreement state", async () => {
    const duplicate = JSON.stringify(matches).replace(
      '"amount":"1.9"',
      '"amount":"9.9","amount":"1.9"',
    );
    const read = vi.fn(
      async () =>
        new Response(duplicate, { headers: { "content-type": "application/json" } }),
    );
    await expect(readBullHireObservation(plan, "5", read)).rejects.toMatchObject({
      code: "BULL_HIRE_OBSERVATION_UNAVAILABLE",
      status: 502,
    });
  });
});
