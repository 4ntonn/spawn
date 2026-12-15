import { describe, expect, it } from "vitest";
import { capabilityItem } from "../src/core/capability-directory";

const item = (name: string) =>
  capabilityItem("room_owner", {
    snapshot: null,
    publication: { room_id: "room_owner", name },
  });

describe("public capability room name", () => {
  it("refuses a published name that renders blank", () => {
    expect(item("INDEX-09")?.name).toBe("INDEX-09");
    expect(item("   ")).toBeNull();
    expect(item("\u2800\u200b")).toBeNull();
  });
});
