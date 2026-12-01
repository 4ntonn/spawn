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
export type WorkDecisionCapability = (typeof workDecisionCapabilities)[number];

/** Model-authored requirement analysis, never authority or factual readiness. */
export const nativeWorkRequirementAnalysis = z
  .object({
    // The advertised strict schema is {type:"array", maxItems:4, items:{enum}}
    // without uniqueItems, so a repeated capability is a conforming answer.
    required_capabilities: z.array(z.enum(workDecisionCapabilities)).max(4),
    unmet_requirements: z.array(z.string().trim().min(1).max(512)).max(6),
    requires_additional_authority: z.boolean(),
    rationale: z.string().trim().min(1).max(1024),
  })
  .strict();
export type NativeWorkRequirementAnalysis = z.infer<
  typeof nativeWorkRequirementAnalysis
>;
