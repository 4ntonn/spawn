import { describe, expect, it } from "vitest";
import { receiverPin } from "../src/core/capability-reachability";

const pin = (services: string[]) => ({
  room_id: "room_abc",
  scope: "sha256:" + "a".repeat(64),
  revision: 1,
  services,
  manifest_sha256: null,
});

describe("capability receiver pin services", () => {
  it("refuses a service named twice in one pin", () => {
    expect(receiverPin.safeParse(pin(["inquiry", "inquiry"])).success).toBe(false);
    expect(receiverPin.safeParse(pin(["inquiry"])).success).toBe(true);
    expect(receiverPin.safeParse(pin(["inquiry", "review"])).success).toBe(true);
  });
});
