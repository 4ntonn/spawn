import { describe, expect, it } from "vitest";
import { config, room } from "../../src/api/roomSchemas";

// A compatibility respelling (fullwidth letters, a circled digit, a
// vulgar fraction, a keycap) renders as the plain entry, like the
// room-name, workflow-tag and look-name keys, so it is the same
// question or shot id for the duplicate rules; case stays distinct.
describe("room config duplicate keys fold compatibility spellings", () => {
  it("rejects a fullwidth respelling of a research question", () => {
    const result = config.safeParse({
      kind: "research",
      questions: ["What is X?", "Ｗｈａｔ ｉｓ Ｘ?"],
      citation_policy: "provided_sources_only",
    });
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.issues.map((issue) => issue.message)).toContain(
        "Duplicate question in questions",
      );
  });

  it("rejects an edge-padded respelling of a research question", () => {
    for (const questions of [
      ["What is X?", "　What is X?"],
      ["What is X?", "　Ｗｈａｔ ｉｓ Ｘ?"],
    ]) {
      const result = config.safeParse({
        kind: "research",
        questions,
        citation_policy: "provided_sources_only",
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues.map((issue) => issue.message)).toContain(
          "Duplicate question in questions",
        );
    }
  });

  it("rejects circled, fraction and keycap respellings of a shot_id", () => {
    const shot = (shot_id: string) => ({
      shot_id,
      description: "Shot.",
      duration_seconds: null,
    });
    for (const shots of [
      [shot("intro 1"), shot("ｉｎｔｒｏ ①")],
      [shot("part 1/2"), shot("part ½")],
      [shot("part 1"), shot("part 1️⃣")],
    ]) {
      const result = config.safeParse({
        kind: "video",
        storyboard: "Board.",
        shots,
      });
      expect(result.success).toBe(false);
      if (!result.success)
        expect(result.error.issues.map((issue) => issue.message)).toContain(
          "Duplicate shot_id in shots",
        );
    }
  });

  it("keeps a mixed number, a superscript and a subscript distinct", () => {
    // NFKC alone expands the mixed number 1\u00BD to 11\u20442, losing
    // the whole-number boundary, and folds both x\u00B2 and x\u2082 to
    // x2. Those are different quantities, so a retained room holding
    // both spellings must stay readable; only the standalone fraction
    // and the intended respellings above fold onto the plain entry.
    const questions = [
      "What happens after 1\u00BD hours?",
      "What happens after 11/2 hours?",
      "Is the area x\u00B2?",
      "Is the area x\u2082?",
    ];
    expect(
      config.safeParse({
        kind: "research",
        questions,
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(true);
    const shot = (shot_id: string) => ({
      shot_id,
      description: "Shot.",
      duration_seconds: null,
    });
    expect(
      config.safeParse({
        kind: "video",
        storyboard: "Board.",
        shots: [shot("part 1\u00BD"), shot("part 11/2"), shot("x\u00B2"), shot("x\u2082")],
      }).success,
    ).toBe(true);
    // A circled or keycap whole digit is still a mixed number.
    for (const whole of ["\u2460", "1\ufe0f\u20e3"]) {
      expect(
        config.safeParse({
          kind: "research",
          questions: [`After ${whole}\u00BD hours?`, "After 1\u00BD hours?"],
          citation_policy: "provided_sources_only",
        }).success,
      ).toBe(false);
      expect(
        config.safeParse({
          kind: "research",
          questions: [`After ${whole}\u00BD hours?`, "After 11/2 hours?"],
          citation_policy: "provided_sources_only",
        }).success,
      ).toBe(true);
    }
    // Superscript modifier letters keep their position, circled zero
    // is a whole digit in a mixed number, and an ignored joiner
    // between the whole digit and the fraction does not move the
    // boundary — in questions, shot ids and the retained-room reader.
    const scriptQuestions = [
      "What is A\u1d40?",
      "What is AT?",
      "What is x\u1d4f?",
      "What is xk?",
      "After 1\u24ea\u00BD hours?",
      "After 101/2 hours?",
      "After 1\u034f\u00BD hours?",
      "After 11/2 hours?",
    ];
    expect(
      config.safeParse({
        kind: "research",
        questions: scriptQuestions,
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(true);
    expect(
      config.safeParse({
        kind: "research",
        questions: ["After 1\u24ea\u00BD hours?", "After 10\u00BD hours?"],
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(false);
    expect(
      config.safeParse({
        kind: "research",
        questions: ["After 1\u034f\u00BD hours?", "After 1\u00BD hours?"],
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(false);
    expect(
      room.safeParse({
        room_id: "room-1",
        project_id: "proj-1",
        revision: 3,
        kind: "research",
        name: "Retained room",
        description: "",
        visibility: "private",
        brief: "",
        config: {
          kind: "research",
          questions: scriptQuestions,
          citation_policy: "provided_sources_only",
        },
        roles: [],
        context: [],
        linked_tasks: [],
        artifacts: [],
        capabilities: [],
        session: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      }).success,
    ).toBe(true);
    for (const questions of [
      ["Part 1\u22152?", "Part 1/2?"],
      ["Includes methodology?", "Incl\ufeffudes methodology?"],
      ["Includes methodology?", "Incl\u034fudes methodology?"],
    ])
      expect(
        config.safeParse({
          kind: "research",
          questions,
          citation_policy: "provided_sources_only",
        }).success,
      ).toBe(false);
    expect(
      room.safeParse({
        room_id: "room-1",
        project_id: "proj-1",
        revision: 3,
        kind: "research",
        name: "Retained room",
        description: "",
        visibility: "private",
        brief: "",
        config: {
          kind: "research",
          questions,
          citation_policy: "provided_sources_only",
        },
        roles: [],
        context: [],
        linked_tasks: [],
        artifacts: [],
        capabilities: [],
        session: null,
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      }).success,
    ).toBe(true);
  });

  it("keeps case-distinct entries distinct", () => {
    expect(
      config.safeParse({
        kind: "research",
        questions: ["What is X?", "what is x?"],
        citation_policy: "provided_sources_only",
      }).success,
    ).toBe(true);
  });
});
