import { describe, expect, it } from "vitest";
import { characterCapabilities } from "../../src/api/characterMediaSchemas";

function makeCapabilities(available: boolean, reason: string | null) {
  return {
    version: "character-room-capabilities-v1" as const,
    available,
    reason,
    reference_transport: "private_inline_images" as const,
    live_avatar_available: false as const,
    recipes: [],
    references: [],
  };
}

describe("characterCapabilities available/reason consistency", () => {
  it("accepts available capabilities with null reason and unavailable capabilities with a reason", () => {
    expect(
      characterCapabilities.safeParse(makeCapabilities(true, null)).success,
    ).toBe(true);
    expect(
      characterCapabilities.safeParse(
        makeCapabilities(false, "Provider disabled"),
      ).success,
    ).toBe(true);
  });

  it("rejects available capabilities that also specify a non-null reason", () => {
    const parsed = characterCapabilities.safeParse(
      makeCapabilities(true, "Provider disabled"),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["reason"],
            message:
              "Available character capabilities must not include a reason",
          }),
        ]),
      );
    }
  });
});
