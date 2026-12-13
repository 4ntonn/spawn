import { describe, expect, it } from "vitest";
import { bullCoverageCatalogue } from "../src/external-work/bull-room-coverage";

const BLANK = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

function makeCatalogue(roomOverrides: Record<string, unknown> = {}) {
  return {
    version: 1 as const,
    rooms: [
      {
        id: "room-alpha",
        definition_hash: "sha256:" + "a".repeat(64),
        input: "brief",
        deliverable: "report",
        acceptance: "complete",
        stages: [{ id: "draft", contributor: "agent" as const, evidence: "text" as const }],
        exchanges: [] as unknown[],
        ...roomOverrides,
      },
    ],
    native_targets: [] as unknown[],
  };
}

describe("bull coverage catalogue visible text", () => {
  it("accepts visible catalogue text", () => {
    expect(bullCoverageCatalogue.safeParse(makeCatalogue()).success).toBe(true);
  });

  it("rejects blank-rendering room id, input, deliverable, acceptance or stage id", () => {
    for (const blank of BLANK) {
      for (const field of ["id", "input", "deliverable", "acceptance"] as const) {
        expect(
          bullCoverageCatalogue.safeParse(makeCatalogue({ [field]: blank })).success,
        ).toBe(false);
      }
      expect(
        bullCoverageCatalogue.safeParse(
          makeCatalogue({
            stages: [{ id: blank, contributor: "agent", evidence: "text" }],
          }),
        ).success,
      ).toBe(false);
    }
  });
});
