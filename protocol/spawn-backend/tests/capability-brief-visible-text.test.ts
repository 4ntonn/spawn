import { describe, expect, it } from "vitest";
import { capabilityCommand } from "../src/core/capability-reachability";

const send = (quoted_brief: string) => ({
  action: "send",
  room_id: "room_sender_1",
  key: "one",
  body: {
    expected_revision: 1,
    admission_revision: 1,
    target_room_id: "room_target_1",
    service_id: "inquiry.review",
    quoted_brief,
  },
});

describe("capability quoted_brief visible text", () => {
  it("refuses a brief with nothing visible in it", () => {
    for (const brief of ["\u200b\u200b", "\u2800", "\ufeff \u2060", "\u{13430}"]) {
      expect(capabilityCommand.safeParse(send(brief)).success).toBe(false);
    }
  });
  it("refuses spoofing or corrupting characters inside visible text", () => {
    for (const brief of [
      "Review \u202eevidence",
      "Review \u2066evidence\u2069",
      "Review\u0085evidence",
      "Review \ud800evidence",
        "Review \u200eevidence",
        "Review \u200fevidence",
        "Review \u061cevidence",
        "Review \u206aevidence",
        "Review \u{e0065}evidence",
        "Review \u{e0100}evidence",
    ]) {
      expect(capabilityCommand.safeParse(send(brief)).success).toBe(false);
    }
  });
  it("still accepts ordinary multiline and shaped text", () => {
    for (const brief of [
      "Review supplied evidence\nSecond line\tindented",
      "Family \u{1f468}\u200d\u{1f469}\u200d\u{1f467} review",
      "\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 review",
    ]) {
      expect(capabilityCommand.safeParse(send(brief)).success).toBe(true);
    }
  });
});
