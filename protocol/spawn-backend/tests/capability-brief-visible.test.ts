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

describe("capability quoted brief", () => {
  it("refuses a brief of only blank-rendering characters", () => {
    expect(capabilityCommand.safeParse(send("\u2800\u200B")).success).toBe(false);
    expect(capabilityCommand.safeParse(send("please quote this")).success).toBe(true);
  });
});
