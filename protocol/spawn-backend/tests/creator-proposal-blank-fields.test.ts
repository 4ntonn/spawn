import { describe, expect, it } from "vitest";
import { creatorProposal } from "../../src/api/creatorPipelineSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const blanks = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeProposal() {
  return {
    proposal_id: "prop_1",
    instruction: "Generate a teaser clip",
    pipeline_id: "pipe_1",
    room_id: "room_1",
    source_revision: 1,
    source_hash: digest,
    capability_hash: digest,
    coordinator_revision: 1,
    phase: "ready",
    quote_hash: digest,
    quote: {
      max_budget_micro_usd: "1000",
      per_call_maximum_micro_usd: "1000",
      expires_at: 1_700_000_000_000,
      model_route_id: "route_1",
      pricing_revision: null as string | null,
    },
    definition: null,
    error: null as string | null,
  };
}

describe("blank-rendering creator proposal fields", () => {
  it("accepts visible values and null pricing_revision/error", () => {
    expect(creatorProposal.safeParse(makeProposal()).success).toBe(true);
    const visible = makeProposal();
    visible.quote.pricing_revision = "pricing-2026-12";
    visible.error = "planner unavailable";
    expect(creatorProposal.safeParse(visible).success).toBe(true);
  });

  it("rejects a blank-rendering phase, model_route_id, pricing_revision and error at their own paths", () => {
    for (const bad of blanks) {
      const byPhase = makeProposal();
      byPhase.phase = bad;
      const phaseParsed = creatorProposal.safeParse(byPhase);
      expect(phaseParsed.success, `phase ${JSON.stringify(bad)}`).toBe(false);
      if (!phaseParsed.success)
        expect(phaseParsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["phase"] }),
          ]),
        );

      const byRoute = makeProposal();
      byRoute.quote.model_route_id = bad;
      const routeParsed = creatorProposal.safeParse(byRoute);
      expect(routeParsed.success, `model_route_id ${JSON.stringify(bad)}`).toBe(false);
      if (!routeParsed.success)
        expect(routeParsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["quote", "model_route_id"] }),
          ]),
        );

      const byPricing = makeProposal();
      byPricing.quote.pricing_revision = bad;
      const pricingParsed = creatorProposal.safeParse(byPricing);
      expect(pricingParsed.success, `pricing_revision ${JSON.stringify(bad)}`).toBe(false);
      if (!pricingParsed.success)
        expect(pricingParsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["quote", "pricing_revision"] }),
          ]),
        );

      const byInstruction = makeProposal();
      byInstruction.instruction = bad;
      const instructionParsed = creatorProposal.safeParse(byInstruction);
      expect(instructionParsed.success, `instruction ${JSON.stringify(bad)}`).toBe(false);
      if (!instructionParsed.success)
        expect(instructionParsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["instruction"] }),
          ]),
        );

      const byError = makeProposal();
      byError.error = bad;
      const errorParsed = creatorProposal.safeParse(byError);
      expect(errorParsed.success, `error ${JSON.stringify(bad)}`).toBe(false);
      if (!errorParsed.success)
        expect(errorParsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ path: ["error"] }),
          ]),
        );
    }
  });
});
