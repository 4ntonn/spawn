import { describe, expect, it } from "vitest";
import { editSkills, verifiedSkillsHash } from "../../src/core/room-skills";
import type { RoomWorkspace } from "../../src/room-contracts";

describe("room skills edit isolation", () => {
  it("mutating an edited manifest does not rewrite the retained skills", () => {
    const first = editSkills({} as RoomWorkspace, {
      expected_revision: 1,
      skills: [
        { skill_id: "alpha", instructions: "First" },
        { skill_id: "gamma", instructions: "Unedited" },
      ],
    });
    const room = { ...first } as unknown as RoomWorkspace;
    const second = editSkills(room, {
      expected_revision: 2,
      skills: [
        { skill_id: "alpha", instructions: "First, revised" },
        { skill_id: "beta", instructions: "Second" },
      ],
      local_capability_tags: ["tag-one"],
    });

    second.skills[0]!.instructions = "mutated";
    second.skills[0]!.dependency_digests.push("mutated");
    second.skills[1]!.instructions = "mutated";
    second.skills[2]!.instructions = "mutated";
    second.local_capability_tags.push("mutated");

    expect(first.skills[0]).toEqual({
      skill_id: "alpha",
      version: 1,
      instructions: "First",
      dependency_digests: [],
    });
    expect(first.skills[1]!.instructions).toBe("Unedited");
    expect(first.local_capability_tags).toEqual([]);
    expect(verifiedSkillsHash(room)).toBe(first.skills_manifest_sha256);
  });
});
