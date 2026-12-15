import { z } from "zod";
import { assert, bytes, hasVisibleLabel, noSecrets } from "../common";
import type { RoomWorkspace } from "../room-contracts";
import { sha256Hex, skillDependencyDigests, type BackroomManifest } from "./platform-room-seed-manifest";
import type { ForkDependencies } from "./room-fork-manifest";

const identifier = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,95}$/)
  .refine(noSecrets);
// \S alone admits instructions made only of blank-rendering characters
// (zero-width/format controls, the braille blank, a lone combining mark),
// which display as nothing in the room definition. Require a visible base,
// as the shared label rule does; marks on visible text stay allowed.
const instruction = z.string().min(1).max(4096).refine(hasVisibleLabel).refine(noSecrets);
const skillEdit = z.strictObject({ skill_id: identifier, instructions: instruction });
export const roomSkillsBody = z
  .strictObject({
    expected_revision: z.int().positive(),
    skills: z.array(skillEdit).min(1).max(64).optional(),
    stage_instructions: z.record(identifier, instruction).optional(),
    local_capability_tags: z.array(identifier).max(64).optional(),
  })
  .refine(
    (body) =>
      !!body.skills || !!Object.keys(body.stage_instructions ?? {}).length || !!body.local_capability_tags,
  );

export interface RoomSkill {
  skill_id: string;
  version: number;
  service_id?: string;
  dependency_digests: string[];
  instructions?: string;
}
export interface RoomSkills {
  skills: RoomSkill[];
  stage_instructions: Record<string, string>;
  local_capability_tags: string[];
  skills_manifest_sha256: string;
}

function manifest(
  skills: RoomSkill[],
  stage_instructions: Record<string, string>,
  local_capability_tags: string[],
): RoomSkills {
  // The returned manifest becomes the room's next retained revision, so it
  // must not alias the current one: editSkills carries unedited skill
  // objects (and an edited skill's dependency_digests) over from the room,
  // and a caller mutating the result would otherwise rewrite the retained
  // skills in place and break their verified hash.
  const payload = {
    skills: structuredClone(skills),
    stage_instructions: { ...stage_instructions },
    local_capability_tags: [...local_capability_tags],
  };
  assert(
    skills.length <= 64 &&
      Object.keys(stage_instructions).length <= 64 &&
      bytes(JSON.stringify(payload)) <= 32768,
    "ROOM_SKILLS_LIMIT",
    422,
  );
  return { ...payload, skills_manifest_sha256: sha256Hex(payload) };
}

export function inheritedSkills(source: BackroomManifest): RoomSkills {
  return manifest(
    structuredClone(source.skills),
    Object.fromEntries(source.native_stages.map((step) => [step.id, step.action])),
    [],
  );
}

// A retained definition is independent of future catalogue releases. Recompute
// each installed dependency from the child's own bytes, never a live parent.
function checkDependencies(skills: RoomSkill[], dependencies?: ForkDependencies) {
  const incomplete = "FORK_DEPENDENCY_INCOMPLETE";
  if (dependencies) {
    const { definition, definition_sha256 } = dependencies;
    assert(
      Array.isArray(dependencies.services) &&
        Array.isArray(dependencies.native_stages) &&
        Array.isArray(dependencies.declared_capabilities) &&
        dependencies.custodian &&
        (definition ? sha256Hex(definition) : null) === definition_sha256,
      incomplete,
      409,
    );
  }
  for (const skill of skills) {
    assert(Array.isArray(skill.dependency_digests), incomplete, 409);
    if (!skill.service_id) {
      assert(skill.dependency_digests.length === 0, incomplete, 409);
      continue;
    }
    const service = dependencies?.services.find((s) => s?.service_id === skill.service_id);
    assert(
      dependencies &&
        service &&
        sha256Hex(skill.dependency_digests) === sha256Hex(skillDependencyDigests(dependencies, service)),
      incomplete,
      409,
    );
  }
}

export function verifiedSkillsHash(room: RoomWorkspace) {
  const { skills, stage_instructions, local_capability_tags, skills_manifest_sha256 } = room;
  if (
    !skills &&
    !stage_instructions &&
    !local_capability_tags &&
    !skills_manifest_sha256 &&
    !room.skill_dependencies &&
    !room.cloned_from_manifest_sha256
  )
    return undefined;
  assert(
    skills &&
      stage_instructions &&
      local_capability_tags &&
      skills_manifest_sha256 === sha256Hex({ skills, stage_instructions, local_capability_tags }) &&
      new Set(skills.map((skill) => skill?.skill_id)).size === skills.length,
    "ROOM_SKILLS_CORRUPT",
    409,
  );
  checkDependencies(skills, room.skill_dependencies);
  return skills_manifest_sha256;
}

// Instructions are local data. Neither tags nor skill names install a tool,
// mutate a service declaration, or grant any of the advertised capabilities.
export function editSkills(room: RoomWorkspace, input: z.infer<typeof roomSkillsBody>): RoomSkills {
  verifiedSkillsHash(room);
  const skills = new Map((room.skills ?? []).map((s) => [s.skill_id, s]));
  const edits = input.skills ?? [];
  assert(new Set(edits.map((edit) => edit.skill_id)).size === edits.length, "INVALID_BODY", 422);
  for (const { skill_id, instructions } of edits) {
    const old = skills.get(skill_id);
    if (old?.instructions === instructions) continue;
    const version = (old?.version ?? 0) + 1;
    assert(Number.isSafeInteger(version), "ROOM_SKILL_VERSION_EXHAUSTED", 409);
    skills.set(skill_id, {
      ...old,
      skill_id,
      version,
      instructions,
      dependency_digests: old?.dependency_digests ?? [],
    });
  }
  const stages = room.skill_dependencies?.native_stages ?? room.discovery?.steps;
  if (stages?.length)
    assert(
      Object.keys(input.stage_instructions ?? {}).every((id) => stages.some((step) => step.id === id)),
      "ROOM_STAGE_NOT_FOUND",
      422,
    );
  const tags = input.local_capability_tags ?? room.local_capability_tags ?? [];
  assert(new Set(tags).size === tags.length, "INVALID_BODY", 422);
  return manifest(
    [...skills.values()],
    { ...room.stage_instructions, ...input.stage_instructions },
    [...tags].sort(),
  );
}
