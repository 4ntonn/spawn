import { describe, expect, it } from "vitest";
import { editSkills } from "../src/core/room-skills";
import type { RoomWorkspace } from "../src/room-contracts";

const room = (extra: Record<string, unknown> = {}) =>
  extra as unknown as RoomWorkspace;

describe("editSkills stage instructions", () => {
  it("refuses stage instructions on a room with no stages", () => {
    expect(() =>
      editSkills(room(), {
        expected_revision: 1,
        stage_instructions: { "stage-1": "Do the stage work" },
      }),
    ).toThrow(/ROOM_STAGE_NOT_FOUND/);
  });

  it("still accepts skill edits and instructions for real stages", () => {
    expect(
      editSkills(room(), {
        expected_revision: 1,
        skills: [{ skill_id: "skill-1", instructions: "Do the work" }],
      }).skills,
    ).toHaveLength(1);
    const staged = room({ discovery: { steps: [{ id: "stage-1" }] } });
    expect(
      editSkills(staged, {
        expected_revision: 1,
        stage_instructions: { "stage-1": "Do the stage work" },
      }).stage_instructions,
    ).toEqual({ "stage-1": "Do the stage work" });
    expect(() =>
      editSkills(staged, {
        expected_revision: 1,
        stage_instructions: { "stage-2": "Do the other work" },
      }),
    ).toThrow(/ROOM_STAGE_NOT_FOUND/);
  });
});
