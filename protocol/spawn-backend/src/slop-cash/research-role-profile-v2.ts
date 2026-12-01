/** Proposed v2 profile; v1 role plans and retained originals remain unchanged.
 * This is a planner, not an assignment authorizer. S1 resolves verified
 * principals, leases, grants, selected bytes and paid admission before dispatch.
 */
export const DELTA_ROLE_PROFILE = "slop_cash_v2" as const;
export type DeltaRole = "derivation" | "counterexample" | "synthesis" | "formalization" | "independent_review";
export type DeltaRoleProfile = {
  role: DeltaRole;
  depends_on: readonly DeltaRole[];
  inputs: readonly string[];
  outputs: readonly string[];
  functions: readonly string[];
  ceilings: { wall_ms: number; model_tokens: number; tool_calls: number; output_bytes: number };
  stop: string;
};
const limits = (wall_ms: number, model_tokens: number, tool_calls: number, output_bytes: number) =>
  ({ wall_ms, model_tokens, tool_calls, output_bytes });
/** Proposed upper ceilings, never budget or grant authority. A qualified host
 * may narrow them; absent an approved budget, no paid dispatch is allowed.
 * Full validator execution uses its independently pinned resource profile.
 */
export function deltaRoleProfiles(): readonly DeltaRoleProfile[] {
  return [
    { role: "derivation", depends_on: [], inputs: ["mission", "baseline_receipts", "approved_definitions"],
      outputs: ["derivation_attempt", "hypotheses", "unresolved_obligations", "attributed_sources"],
      functions: ["read_selected", "derive", "retain_attempt"], ceilings: limits(900000, 16000, 32, 131072),
      stop: "bounded derivation or explicit negative/unknown result; no proof claim" },
    { role: "counterexample", depends_on: [], inputs: ["mission", "baseline_receipts", "approved_definitions"],
      outputs: ["counterexample_attempt", "witness_or_search_bounds", "attributed_sources"],
      functions: ["read_selected", "search_counterexample", "retain_attempt"], ceilings: limits(900000, 16000, 32, 131072),
      stop: "verified witness candidate or exhausted search/unknown; no absence claim" },
    { role: "synthesis", depends_on: ["derivation", "counterexample"],
      inputs: ["mission", "both_original_attempts"], outputs: ["scoped_claim", "obligations", "attribution"],
      functions: ["read_selected", "compare_attempts", "retain_synthesis"], ceilings: limits(600000, 12000, 16, 65536),
      stop: "one exact scoped candidate or explicit unresolved result; no promotion of conditional claims" },
    { role: "formalization", depends_on: ["synthesis"],
      inputs: ["mission", "selected_synthesis", "exact_source", "validator_policy"],
      outputs: ["candidate_bytes", "statement", "imports", "axioms_requested", "attribution"],
      functions: ["read_selected", "write_isolated_candidate", "retain_candidate"], ceilings: limits(1800000, 24000, 48, 262144),
      stop: "immutable candidate or negative/unknown; never bypass validator or submit upstream" },
    { role: "independent_review", depends_on: ["formalization"],
      inputs: ["mission", "selected_candidate", "complete_validator_receipts", "axiom_audit", "attribution"],
      outputs: ["review_receipt", "claim_scope", "attribution_findings"],
      functions: ["read_selected", "review_statement", "review_attribution", "retain_review"], ceilings: limits(900000, 16000, 24, 131072),
      stop: "approve scoped result, reject, or unknown; never replace original candidate" },
  ];
}
export interface DeltaVerifiedProgress {
  mission_sha256: string;
  baseline_complete: boolean;
  baseline_mission_sha256: string | null;
  complete: readonly DeltaRole[];
  active: readonly DeltaRole[];
  synthesis_sha256: string | null;
  candidate_sha256: string | null;
  validation_complete: boolean;
  validated_candidate_sha256: string | null;
  review_candidate_sha256: string | null;
  candidate_author_principals: readonly string[];
  proposed_reviewer_principal: string | null;
  cancelled: boolean;
}
const digest = (value: unknown): value is string =>
  typeof value === "string" && /^sha256:[a-f0-9]{64}$/.test(value);
const optionalDigest = (value: unknown) => value === null || digest(value);
const principal = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value);

/** Consume only a host-verified projection of retained facts; this function
 * cannot verify receipts, create assignments or certify acceptance.
 * Inconsistent history stops all dispatch. Completed synthesis/formalization
 * without selected bytes is a bounded stop, not permission to create new work.
 */
export function readyDeltaRoles(progress: DeltaVerifiedProgress): DeltaRole[] {
  const profiles = deltaRoleProfiles();
  const known = new Set(profiles.map(profile => profile.role));
  if (!progress || progress.cancelled !== false || progress.baseline_complete !== true ||
      !digest(progress.mission_sha256) || progress.baseline_mission_sha256 !== progress.mission_sha256 ||
      typeof progress.validation_complete !== "boolean" ||
      !optionalDigest(progress.synthesis_sha256) || !optionalDigest(progress.candidate_sha256) ||
      !optionalDigest(progress.validated_candidate_sha256) || !optionalDigest(progress.review_candidate_sha256) ||
      !Array.isArray(progress.complete) || !Array.isArray(progress.active) ||
      !Array.isArray(progress.candidate_author_principals) ||
      !progress.candidate_author_principals.every(principal) ||
      !(progress.proposed_reviewer_principal === null || principal(progress.proposed_reviewer_principal))) return [];
  const complete = new Set(progress.complete);
  const active = new Set(progress.active);
  if (complete.size !== progress.complete.length || active.size !== progress.active.length ||
      [...complete, ...active].some(role => !known.has(role)) ||
      [...complete].some(role => active.has(role))) return [];
  if (profiles.some(profile => (complete.has(profile.role) || active.has(profile.role)) &&
      !profile.depends_on.every(role => complete.has(role)))) return [];
  const selectedSynthesis = complete.has("synthesis") && digest(progress.synthesis_sha256);
  const selectedCandidate = complete.has("formalization") && digest(progress.candidate_sha256);
  if ((progress.synthesis_sha256 !== null && !selectedSynthesis) ||
      ((active.has("formalization") || complete.has("formalization")) && !selectedSynthesis) ||
      (progress.candidate_sha256 !== null && !selectedCandidate) ||
      (selectedCandidate !== (progress.candidate_author_principals.length > 0)) ||
      new Set(progress.candidate_author_principals).size !== progress.candidate_author_principals.length ||
      (progress.validation_complete
        ? !selectedCandidate || progress.validated_candidate_sha256 !== progress.candidate_sha256
        : progress.validated_candidate_sha256 !== null) ||
      (progress.review_candidate_sha256 !== null &&
        (!progress.validation_complete || progress.review_candidate_sha256 !== progress.candidate_sha256))) return [];
  const reviewReady = selectedCandidate && progress.validation_complete &&
    progress.review_candidate_sha256 === progress.candidate_sha256 &&
    progress.proposed_reviewer_principal !== null &&
    !progress.candidate_author_principals.includes(progress.proposed_reviewer_principal);
  if ((active.has("independent_review") || complete.has("independent_review")) && !reviewReady) return [];
  return profiles.filter(profile => {
    if (complete.has(profile.role) || active.has(profile.role)) return false;
    if (!profile.depends_on.every(role => complete.has(role))) return false;
    if (profile.role === "formalization") return selectedSynthesis;
    if (profile.role === "independent_review") return reviewReady;
    return true;
  }).map(profile => profile.role);
}
