import { describe, expect, it } from "vitest";
import { sha256Hex } from "../../src/core/platform-room-seed-manifest";
import { editSkills, verifiedSkillsHash } from "../../src/core/room-skills";

function roomWith(skills: unknown[], tags: string[] = []) {
  const stage_instructions = {};
  return {
    skills,
    stage_instructions,
    local_capability_tags: tags,
    skills_manifest_sha256: sha256Hex({
      skills,
      stage_instructions,
      local_capability_tags: tags,
    }),
  } as never;
}

const skill = (skill_id: string, version: number) => ({
  skill_id,
  version,
  dependency_digests: [],
});

describe("retained room skills shape", () => {
  it("accepts unique skill ids and tags with a matching hash", () => {
    const room = roomWith([skill("alpha", 1), skill("beta", 3)], ["local"]);
    expect(verifiedSkillsHash(room)).toBe(
      (room as { skills_manifest_sha256: string }).skills_manifest_sha256,
    );
  });

  it("refuses duplicate skill ids even when the hash matches", () => {
    const room = roomWith([skill("alpha", 1), skill("alpha", 2)]);
    expect(() => verifiedSkillsHash(room)).toThrow("ROOM_SKILLS_CORRUPT");
    expect(() =>
      editSkills(room, { expected_revision: 1, local_capability_tags: [] }),
    ).toThrow("ROOM_SKILLS_CORRUPT");
  });

  it("refuses duplicate local capability tags with a matching hash", () => {
    const room = roomWith([skill("alpha", 1)], ["local", "local"]);
    expect(() => verifiedSkillsHash(room)).toThrow("ROOM_SKILLS_CORRUPT");
  });
});
