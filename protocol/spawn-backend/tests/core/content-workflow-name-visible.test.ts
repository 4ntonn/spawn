import { describe, expect, it } from "vitest";
import { contentWorkflowSaveCommand } from "../../../src/api/contentWorkflowSchemas";

const baseSave = {
  source_run_id: "run_1",
  expected_run_revision: 1,
  expected_room_revision: 1,
  name: "Launch flow",
  summary: "Short promo flow",
  tags: ["promo"],
};

describe("contentWorkflowSaveCommand name visibility", () => {
  it("accepts a visible name", () => {
    expect(contentWorkflowSaveCommand.safeParse(baseSave).success).toBe(true);
  });
  it("rejects a name or tag of only control or format characters", () => {
    for (const blank of ["\u0007", "\uFFF9", "\u{13430}"]) {
      expect(contentWorkflowSaveCommand.safeParse({ ...baseSave, name: blank }).success).toBe(false);
      expect(contentWorkflowSaveCommand.safeParse({ ...baseSave, tags: [blank] }).success).toBe(false);
    }
  });
});
