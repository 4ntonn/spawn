import { z } from "zod";
import { hash } from "../common.ts";

const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\u2800]/gu;
const text = z
  .string()
  .min(1)
  .refine((value) => value.replace(BLANK_RENDERING, "").length > 0);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/);
export const campusIdSchema = z.string().regex(/^C(0[1-9]|1[01])$/);
const stage = z.strictObject({
  id: identifier,
  contributor: z.enum(["agent", "human"]),
  evidence: z.enum(["text", "image", "video", "record"]),
  manualEvidence: z.enum(["record", "image", "video"]).optional(),
  roleId: identifier,
  action: text,
  // Absent means previous stage. An explicit empty array means blind review.
  inputStepIds: z.array(identifier).optional(),
  roleName: text,
});
const prompt = z.strictObject({
  type: z.literal("string"),
  minLength: z.literal(1),
  description: text,
});
const service = z.strictObject({
  service_id: identifier,
  title: text,
  required_inputs_schema: z.strictObject({
    type: z.literal("object"),
    properties: z.strictObject({
      brief: prompt,
      materials_and_permissions: prompt,
    }),
    required: z.tuple([
      z.literal("brief"),
      z.literal("materials_and_permissions"),
    ]),
    additionalProperties: z.literal(false),
  }),
  permitted_outputs_and_rights: z.strictObject({
    outputs: z.array(text).min(1),
    rights_scope: z.literal("private_review_only"),
  }),
  expected_turnaround_sec: z.int().positive(),
  base_price_micro_usd: z.string().regex(/^(0|[1-9][0-9]*)$/),
  currency: z.literal("USDC"),
  verification_predicate: z.strictObject({
    type: z.literal("review_against_evidence"),
    acceptance: text,
    required_stage_ids: z.array(identifier),
  }),
});

export const backroomManifestSchema = z.strictObject({
  schema_version: z.literal("spawn.public-backroom-manifest.v1"),
  room_id: z.string().regex(/^(The Backrooms|[A-Z0-9]+-[0-9]{2})$/),
  site: z.string().regex(/^F01-(0[1-9]|1[01])-(0[1-9]|1[0-4])$/),
  campus_id: campusIdSchema,
  source_kind: z.enum(["nativeTarget", "blueprint", "other"]),
  // Public descriptors carry no live workspace identity or authority.
  native_target_room_id: z.null(),
  source_manifest_sha256: digest,
  definition_sha256: digest.nullable(),
  registry_room_sha256: digest,
  archetype: z.enum(["research", "art", "coding", "video", "live_avatar"]),
  video_tool: z.enum(["clips", "memes"]).optional(),
  visibility_default: z.literal("private"),
  automatic_runs: z.literal(false),
  custodian: z.strictObject({
    name: text,
    persona: text,
    duties: z.array(text).min(1),
  }),
  services: z.array(service).min(1),
  skills: z
    .array(
      z.strictObject({
        skill_id: identifier,
        version: z.int().positive(),
        service_id: identifier,
        dependency_digests: z.array(digest).min(2),
      }),
    )
    .min(1),
  native_stages: z.array(stage),
  declared_capabilities: z
    .array(
      z.enum([
        "room.context",
        "room.artifacts",
        "text.generate",
        "coding.diff_review",
        "coding.repository_write",
        "research.cited_findings",
        "research.web_search",
        "art.image_generate",
        "video.render",
        "avatar.live_session",
        "media.upload",
      ]),
    )
    .min(1),
  manifest_sha256: digest,
});
export type BackroomManifest = z.infer<typeof backroomManifestSchema>;

export const backroomCatalogueSchema = z.strictObject({
  schema_version: z.literal("spawn.public-backroom-manifests.v1"),
  registry_sha256: digest,
  source_catalogue_sha256: digest,
  automatic_runs: z.literal(false),
  offers_enabled: z.literal(false),
  manifests: z.array(backroomManifestSchema).length(111),
});

// Same UTF-8, sorted-object-key canonicalization as discovery definitionHash.
// Digest fields use bare hex. Only the manifest's own digest is excluded.
export const sha256Hex = (value: unknown) => hash(value).slice(7);
type Payload = Pick<
  BackroomManifest,
  "custodian" | "native_stages" | "declared_capabilities" | "definition_sha256"
>;

export function skillDependencyDigests(
  payload: Payload,
  offer: BackroomManifest["services"][number],
) {
  const { custodian, native_stages, declared_capabilities, definition_sha256 } =
    payload;
  return [
    sha256Hex(offer),
    sha256Hex({ custodian, native_stages, declared_capabilities }),
    ...(definition_sha256 ? [definition_sha256] : []),
  ];
}

/** Check content bindings as well as shape. A newly computed outer checksum
 * cannot mask a missing dependency or an altered stage input. */
export function parseBackroomCatalogue(value: unknown) {
  const catalogue = backroomCatalogueSchema.parse(value);
  const ids = new Set<string>(),
    sites = new Set<string>();
  for (const { manifest_sha256, ...m } of catalogue.manifests) {
    const blueprint = m.source_kind === "blueprint";
    const stages = new Set<string>();
    for (const step of m.native_stages) {
      if (
        stages.has(step.id) ||
        step.inputStepIds?.some((id) => !stages.has(id))
      )
        throw new Error("INVALID_BACKROOM_STAGE");
      stages.add(step.id);
    }
    const services = new Map(m.services.map((s) => [s.service_id, s]));
    const hasStages = stages.size > 0;
    if (
      ids.has(m.room_id) ||
      sites.has(m.site) ||
      m.campus_id !== "C" + m.site.slice(4, 6) ||
      blueprint !== hasStages ||
      (m.video_tool && m.archetype !== "video") ||
      (blueprint && !m.definition_sha256) ||
      m.native_target_room_id !== null ||
      new Set(m.declared_capabilities).size !==
        m.declared_capabilities.length ||
      services.size !== m.services.length ||
      m.services.some(
        (s) =>
          hash(s.verification_predicate.required_stage_ids) !==
          hash([...stages]),
      ) ||
      new Set(m.skills.map((s) => s.skill_id)).size !== m.skills.length ||
      m.skills.some((skill) => {
        const offer = services.get(skill.service_id);
        return (
          !offer ||
          hash(skill.dependency_digests) !==
            hash(skillDependencyDigests(m, offer))
        );
      }) ||
      sha256Hex(m) !== manifest_sha256
    )
      throw new Error("INVALID_BACKROOM_MANIFEST: " + m.room_id);
    ids.add(m.room_id);
    sites.add(m.site);
  }
  return catalogue;
}
