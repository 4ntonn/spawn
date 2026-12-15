import { describe, expect, it } from "vitest";
import { roomMods } from "../../src/api/modRefSchemas";

const hash = (ch: string) => `sha256:${ch.repeat(64)}`;

describe("roomMods", () => {
  it("accepts distinct mods with distinct content", () => {
    expect(roomMods.safeParse([
      { id: "alpha", version: 1, hash: hash("a") },
      { id: "beta", version: 2, hash: hash("b") },
    ]).success).toBe(true);
  });

  it("refuses the same content hash installed under two ids", () => {
    expect(roomMods.safeParse([
      { id: "alpha", version: 1, hash: hash("a") },
      { id: "beta", version: 1, hash: hash("a") },
    ]).success).toBe(false);
  });

  it("still refuses the same id twice", () => {
    expect(roomMods.safeParse([
      { id: "alpha", version: 1, hash: hash("a") },
      { id: "alpha", version: 2, hash: hash("b") },
    ]).success).toBe(false);
  });
});
