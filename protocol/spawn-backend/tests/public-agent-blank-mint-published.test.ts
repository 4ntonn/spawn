import { describe, expect, it } from "vitest";
import { publicAgent, publicRoom } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007", "\uFFF9", "\u{13430}"];

const base = {
  agent_id: "agent-1",
  name: "Agent One",
  backstory: "Helpful specialist",
};

describe("blank-rendering publicAgent verified_mint_address / published_at", () => {
  it("rejects a blank-rendering verified_mint_address when present", () => {
    for (const verified_mint_address of blanks) {
      const parsed = publicAgent.safeParse({ ...base, verified_mint_address });
      expect(parsed.success, JSON.stringify(verified_mint_address)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["verified_mint_address"],
              message:
                "publicAgent.verified_mint_address must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("rejects a blank-rendering published_at when present", () => {
    for (const published_at of blanks) {
      const parsed = publicAgent.safeParse({ ...base, published_at });
      expect(parsed.success, JSON.stringify(published_at)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["published_at"],
              message:
                "publicAgent.published_at must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("rejects blank fields on an agent inside a publicRoom", () => {
    const parsed = publicRoom.safeParse({
      room_id: "room-1",
      name: "Room One",
      description: "A room",
      agents: [{ ...base, published_at: "\u2800" }],
      tasks: [],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ path: ["agents", 0, "published_at"] }),
        ]),
      );
    }
  });

  it("accepts absent/null and visible values", () => {
    expect(publicAgent.safeParse(base).success).toBe(true);
    expect(
      publicAgent.safeParse({ ...base, verified_mint_address: null }).success,
    ).toBe(true);
    expect(
      publicAgent.safeParse({
        ...base,
        verified_mint_address: "Mint1111111111111111111111111111111111111",
        published_at: "2026-12-07T00:00:00.000Z",
      }).success,
    ).toBe(true);
  });
});
