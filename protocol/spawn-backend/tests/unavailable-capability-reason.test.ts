import { describe, expect, it } from "vitest";
import { capability } from "../../src/api/roomSchemas";
import { characterCapabilities } from "../../src/api/characterMediaSchemas";

function roomCapability(available: boolean, reason: string | null) {
  return {
    name: "text.generate" as const,
    available,
    reason,
    execution_mode: available ? ("live" as const) : ("disabled" as const),
    requires_confirmation: false,
  };
}

function charCapabilities(available: boolean, reason: string | null) {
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

describe("unavailable capability reason", () => {
  it("accepts available with null reason and unavailable with a reason", () => {
    expect(capability.safeParse(roomCapability(true, null)).success).toBe(
      true,
    );
    expect(
      capability.safeParse(roomCapability(false, "Feature disabled")).success,
    ).toBe(true);
    expect(
      characterCapabilities.safeParse(charCapabilities(true, null)).success,
    ).toBe(true);
    expect(
      characterCapabilities.safeParse(
        charCapabilities(false, "Provider disabled"),
      ).success,
    ).toBe(true);
  });

  it("rejects an unavailable room capability with no reason", () => {
    for (const reason of [null, "", "   "]) {
      const parsed = capability.safeParse(roomCapability(false, reason));
      expect(parsed.success, `reason=${JSON.stringify(reason)}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["reason"]);
      }
    }
  });

  it("rejects unavailable character capabilities with no reason", () => {
    for (const reason of [null, "", "   "]) {
      const parsed = characterCapabilities.safeParse(
        charCapabilities(false, reason),
      );
      expect(parsed.success, `reason=${JSON.stringify(reason)}`).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["reason"]);
      }
    }
  });
});
