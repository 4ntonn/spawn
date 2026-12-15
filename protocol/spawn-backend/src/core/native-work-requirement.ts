import { z } from "zod";

/** Routing advertises only currently implemented service outputs. In particular,
 * a coding room is not a shell, and supplied-source research is not web search. */
export const roomRoutingCapability = z.enum([
  "research.cited_findings",
  "coding.diff_review",
  "art.image_generate",
  "art.pixel_grid",
  "video.render",
]);
export type RoomRoutingCapability = z.infer<typeof roomRoutingCapability>;

/** The capabilities a work decision may name: exactly what its prompt and
 * strict response schema offer the model, so the validator neither rejects a
 * conforming answer nor accepts a value the model was never given. */
export const workDecisionCapabilities = [
  "research.cited_findings",
  "coding.diff_review",
  "art.image_generate",
  "video.render",
] as const;
// The prompt and advertised schema are rebuilt from this list on each call,
// while the validators captured it at module load. Freezing it keeps a
// caller that pushes a routing-only capability (art.pixel_grid) from making
// the model an offer the validator then rejects.
Object.freeze(workDecisionCapabilities);
export type WorkDecisionCapability = (typeof workDecisionCapabilities)[number];

// trim().min(1) alone accepts text made only of blank-rendering fillers
// (zero-width space, braille blank, format controls): an unmet requirement
// or rationale that renders as nothing names no requirement and gives no
// reason, so it must contain visible text.
const BLANK_RENDERING_ALL =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const visibleText = (max: number, message: string) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.replace(BLANK_RENDERING_ALL, "").length > 0, message);

/** Model-authored requirement analysis, never authority or factual readiness. */
export const nativeWorkRequirementAnalysis = z
  .object({
    // The advertised strict schema is {type:"array", maxItems:4, items:{enum}}
    // without uniqueItems, so a repeated capability is a conforming answer.
    required_capabilities: z.array(z.enum(workDecisionCapabilities)).max(4),
    unmet_requirements: z
      .array(
        visibleText(
          512,
          "unmet_requirements entry must contain visible text",
        ),
      )
      .max(6),
    requires_additional_authority: z.boolean(),
    rationale: visibleText(1024, "rationale must contain visible text"),
  })
  .strict();
export type NativeWorkRequirementAnalysis = z.infer<
  typeof nativeWorkRequirementAnalysis
>;

/** Versioned external-tool port (Monid program M01, Spawn issue #1122).
 * Additive: retained v1 native work requirements keep their exact meaning
 * and are never reinterpreted as external-tool requests. A port names the
 * room/stage/revision and the exact request digest; it carries no authority
 * by itself — executability still needs a qualified route plus an enabled
 * room binding (see agents/backroom-runtime/src/monid-contracts.ts). */
export const monidExternalToolPortVersion =
  "spawn.monid-external-tool-port.v1" as const;
export const monidExternalToolPortVersions = [
  monidExternalToolPortVersion,
] as const;

const externalToolPortDigest = z
  .string()
  .regex(/^sha256:[a-f0-9]{64}$/);
const externalToolPortId = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/);

// A version identifier is read, compared and negotiated as text, so
// blank-rendering characters (joiners, fillers, format controls) have
// no place in it: padded with one, the same version would list twice
// in supported_versions and negotiate as a different string.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/u;

const externalToolPortVersionString = z
  .string()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      value === value.trim() &&
      !BLANK_RENDERING.test(value),
    "Version identifier must not be blank, have surrounding whitespace, or contain blank-rendering characters",
  );

export const externalToolPort = z
  .object({
    version: z.literal(monidExternalToolPortVersion),
    port_id: externalToolPortId,
    room_id: externalToolPortId,
    stage_id: externalToolPortId,
    workflow_revision: externalToolPortDigest,
    requested_version: externalToolPortVersionString,
    supported_versions: z
      .array(externalToolPortVersionString)
      .min(1)
      .max(8)
      .refine(
        (versions) => new Set(versions).size === versions.length,
        "Duplicate supported_versions entry",
      ),
    request_digest: externalToolPortDigest,
  })
  .strict()
  .superRefine((port, ctx) => {
    if (!(monidExternalToolPortVersions as readonly string[]).includes(port.requested_version))
      ctx.addIssue({ code: "custom", path: ["requested_version"], message: "Unknown external-tool port version" });
    if (!port.supported_versions.includes(port.requested_version))
      ctx.addIssue({ code: "custom", path: ["supported_versions"], message: "Requested version is not supported" });
  });
export type ExternalToolPort = z.infer<typeof externalToolPort>;

/** Negotiate the external-tool port version: accept only a version both sides
 * support and this code knows. Anything else fails explicitly instead of
 * falling back silently to a different contract, and an unknown version can
 * never be "negotiated" into acceptance. */
export function negotiateExternalToolPortVersion(
  supportedVersions: readonly string[],
  requestedVersion: string,
): string {
  if (
    !(monidExternalToolPortVersions as readonly string[]).includes(requestedVersion) ||
    !supportedVersions.includes(requestedVersion)
  ) {
    throw new Error("MONID_EXTERNAL_TOOL_PORT_VERSION_NOT_SUPPORTED");
  }
  return requestedVersion;
}

/** A retained v1 native work requirement analysis is not an external-tool
 * port: it carries no port version at all, so it must never be read as one.
 * The guard validates the whole port shape, not just the version field, so
 * a bare `{ version }` object never narrows to a fully-typed port. */
export function isExternalToolPort(value: unknown): value is ExternalToolPort {
  return externalToolPort.safeParse(value).success;
}
