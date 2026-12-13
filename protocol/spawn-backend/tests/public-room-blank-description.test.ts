import { describe, expect, it } from "vitest";
import { publicRoom } from "../../src/api/schemas";

const baseRoom = { room_id: "room-1", name: "Lobby", description: "A public room", agents: [], tasks: [] };
const blank = ["", "   ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

describe("publicRoom description visible-text guard", () => {
  it("accepts a visible description, including blank-rendering padding", () => {
    expect(publicRoom.safeParse(baseRoom).success).toBe(true);
    expect(publicRoom.safeParse({ ...baseRoom, description: "\u200bA public room\u2800" }).success).toBe(true);
  });

  it("rejects a blank-rendering description at its own path", () => {
    for (const bad of blank) {
      const parsed = publicRoom.safeParse({ ...baseRoom, description: bad });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.path).toEqual(["description"]);
        expect(parsed.error.issues[0]?.message).toBe(
          "publicRoom.description must contain visible text",
        );
      }
    }
  });
});
