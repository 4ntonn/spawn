import { describe, expect, it } from "vitest";
import { capabilityCommand } from "../src/core/capability-reachability";

const send = (quoted_brief: string) => ({
  action: "send",
  room_id: "room_abc",
  key: "key-1",
  body: {
    expected_revision: 1,
    admission_revision: 1,
    target_room_id: "room_xyz",
    service_id: "svc",
    quoted_brief,
  },
});

describe("capability quoted brief display characters", () => {
  it("refuses embedded bidi, C1 and lone-surrogate characters", () => {
    expect(capabilityCommand.safeParse(send("review \u202Eevidence")).success).toBe(false);
    expect(capabilityCommand.safeParse(send("review\u0085evidence")).success).toBe(false);
    expect(capabilityCommand.safeParse(send("review \uD800evidence")).success).toBe(false);
    expect(capabilityCommand.safeParse(send("review\nthe evidence\tcarefully")).success).toBe(true);
  });
});
