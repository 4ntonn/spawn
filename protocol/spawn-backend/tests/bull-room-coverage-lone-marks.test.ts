import { describe, expect, it } from "vitest";
import { bullCoverageCatalogue } from "../src/external-work/bull-room-coverage";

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
        stages: [
          {
            id: "draft",
            contributor: "agent" as const,
            evidence: "text" as const,
          },
        ],
        exchanges: [] as unknown[],
        ...roomOverrides,
      },
    ],
    native_targets: [] as unknown[],
  };
}

describe("bull coverage catalogue lone combining marks", () => {
  it("rejects catalogue text made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing of their own,
    // are not Default_Ignorable and survive trim(), so they passed the
    // visible-text check.
    for (const blank of ["\u0301", "\u20d0", " \u0301 ", "\u0301\u093c"]) {
      for (const field of [
        "id",
        "input",
        "deliverable",
        "acceptance",
      ] as const) {
        expect(
          bullCoverageCatalogue.safeParse(makeCatalogue({ [field]: blank }))
            .success,
          `${field} ${JSON.stringify(blank)}`,
        ).toBe(false);
      }
      expect(
        bullCoverageCatalogue.safeParse(
          makeCatalogue({
            stages: [{ id: blank, contributor: "agent", evidence: "text" }],
          }),
        ).success,
        `stage id ${JSON.stringify(blank)}`,
      ).toBe(false);
    }
  });

  it("still accepts combining marks on a visible base, stored unchanged", () => {
    const parsed = bullCoverageCatalogue.safeParse(
      makeCatalogue({ input: "cafe\u0301 brief" }),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.rooms[0].input).toBe("cafe\u0301 brief");
  });
});
