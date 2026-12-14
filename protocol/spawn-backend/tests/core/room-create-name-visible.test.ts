import { describe, expect, it } from "vitest";
import { roomCreateNameSchema } from "../../src/core/room-fork-store";

describe("room create name visible text", () => {
  it("accepts a visible name and trims surrounding space", () => {
    expect(roomCreateNameSchema.parse("  Research Room  ")).toBe("Research Room");
    expect(roomCreateNameSchema.safeParse("Cafe\u0301").success).toBe(true);
  });

  it("refuses a name of only blank-rendering characters or lone marks", () => {
    for (const blank of ["\u200b", "\u2800", "\u0301", "\uFFF9", "\u{13430}", "   "]) {
      expect(roomCreateNameSchema.safeParse(blank).success, JSON.stringify(blank)).toBe(false);
    }
  });
});
