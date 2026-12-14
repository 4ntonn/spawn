import { describe, expect, it } from "vitest";
import { contentWorkflowSaveCommand } from "../../src/api/contentWorkflowSchemas";

function makeSave(tags: string[]) {
  return {
    source_run_id: "run_1",
    expected_run_revision: 1,
    expected_room_revision: 1,
    name: "Flow",
    summary: "Summary",
    tags,
  };
}

describe("content workflow tag uniqueness", () => {
  it("accepts distinct tags", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["deep fried", "shallow"]))
        .success,
    ).toBe(true);
  });

  it("rejects the same tag in composed and decomposed Unicode", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["caf\u00e9", "cafe\u0301"]))
        .success,
    ).toBe(false);
  });

  it("rejects the same tag with a different whitespace run or invisible format character", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["deep fried", "deep  fried"]),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["hero", "he\u200bro"]))
        .success,
    ).toBe(false);
  });

  it("rejects the same tag separated by a tab, without folding it onto the joined spelling", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["deep fried", "deep\tfried"]),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["deep\tfried", "deepfried"]),
      ).success,
    ).toBe(true);
  });

  it("rejects the same tag padded with an invisible character at either boundary", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["hero", "hero \u200b"]))
        .success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["hero", "\u200b hero"]))
        .success,
    ).toBe(false);
  });

  it("rejects the same tag carrying a control character", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["hero", "hero\u0007"]))
        .success,
    ).toBe(false);
  });

  it("rejects the same tag carrying an interlinear annotation anchor or Egyptian format control", () => {
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["hero", "hero\uFFF9"]))
        .success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["hero", "he\u{13430}ro"]),
      ).success,
    ).toBe(false);
  });
  it("accepts tags that are different quantities", () => {
    // NFKC alone expands the mixed number 1\u00BD to 11\u20442 and
    // folds x\u00B2 and x\u2082 both to x2, refusing distinct tags
    // as duplicates; a standalone fraction still folds to 1/2.
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["1\u00BD hours", "11/2 hours", "x\u00B2", "x\u2082", "A\u1d40A", "ATA", "e\u02e3", "ex"]),
      ).success,
    ).toBe(true);
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["1/2", "\u00BD"]))
        .success,
    ).toBe(false);
    // A circled or keycap whole digit is still a mixed number: it
    // matches the plain spelling and stays distinct from 11/2.
    for (const whole of ["\u2460", "1\ufe0f\u20e3"]) {
      expect(
        contentWorkflowSaveCommand.safeParse(
          makeSave([`${whole}\u00BD hours`, "1\u00BD hours"]),
        ).success,
      ).toBe(false);
      expect(
        contentWorkflowSaveCommand.safeParse(
          makeSave([`${whole}\u00BD hours`, "11/2 hours"]),
        ).success,
      ).toBe(true);
    }
    // Circled zero U+24EA is outside circled 1-20: ①⓪½ is 10½.
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["\u2460\u24ea\u00BD hours", "10\u00BD hours"]),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowSaveCommand.safeParse(
        makeSave(["\u2460\u24ea\u00BD hours", "101/2 hours"]),
      ).success,
    ).toBe(true);
    expect(
      contentWorkflowSaveCommand.safeParse(makeSave(["1\u22152", "1/2"]))
        .success,
    ).toBe(false);
  });
});
