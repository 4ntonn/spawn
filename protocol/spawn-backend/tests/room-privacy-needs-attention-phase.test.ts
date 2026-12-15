import { describe, expect, it } from "vitest";
import { roomPrivacySchema } from "../../src/api/roomPrivacy";

const base = {
  version: "spawn.room-privacy.v1",
  engine: "rings",
  profile: "spawn.private-text.v1",
  state: "needs_attention",
  reason: "PRIVATE_ROOM_STALLED",
  retryable: true,
  checkpoint: null,
};

describe("room privacy needs_attention phase", () => {
  it("refuses a needs-attention room whose phase says ready", () => {
    expect(roomPrivacySchema.safeParse({ ...base, phase: "needs_attention" }).success).toBe(true);
    expect(roomPrivacySchema.safeParse({ ...base, phase: null }).success).toBe(true);
    expect(roomPrivacySchema.safeParse({ ...base, phase: "ready" }).success).toBe(false);
  });
});
