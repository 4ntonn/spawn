import { describe, expect, test } from "vitest";
import { deltaRoleProfiles, readyDeltaRoles, type DeltaVerifiedProgress, type DeltaRole } from "../../src/slop-cash/research-role-profile-v2";

const hash = (value: string) => "sha256:" + value.repeat(64);
const mission = hash("a"), synthesis = hash("b"), candidate = hash("c"), other = hash("d");
const initial: DeltaVerifiedProgress = {
  mission_sha256: mission, baseline_complete: true, baseline_mission_sha256: mission,
  complete: [], active: [], synthesis_sha256: null, candidate_sha256: null,
  validation_complete: false, validated_candidate_sha256: null, review_candidate_sha256: null,
  candidate_author_principals: [], proposed_reviewer_principal: null, cancelled: false,
};
const researchers: DeltaRole[] = ["derivation", "counterexample"];
const synthesized: DeltaRole[] = [...researchers, "synthesis"];
const formalized: DeltaRole[] = [...synthesized, "formalization"];
const readyForReview: DeltaVerifiedProgress = {
  ...initial, complete: formalized, synthesis_sha256: synthesis, candidate_sha256: candidate,
  validation_complete: true, validated_candidate_sha256: candidate, review_candidate_sha256: candidate,
  candidate_author_principals: ["project:author", "project:coauthor"], proposed_reviewer_principal: "independent:owner",
};
describe("Delta v2 planner", () => {
  test("declares exactly five distinct roles", () => {
    expect(deltaRoleProfiles().map(p => p.role)).toEqual([...formalized, "independent_review"]);
  });
  const cases: Array<[string, DeltaVerifiedProgress, DeltaRole[]]> = [
    ["parallel research", initial, researchers],
    ["active attempt not duplicated", {...initial, active: ["derivation"]}, ["counterexample"]],
    ["one completed research", {...initial, complete: ["derivation"]}, ["counterexample"]],
    ["synthesis after both", {...initial, complete: researchers}, ["synthesis"]],
    ["synthesis without selected result stops", {...initial, complete: synthesized}, []],
    ["selected synthesis permits formalization", {...initial, complete: synthesized, synthesis_sha256: synthesis}, ["formalization"]],
    ["formalization without candidate stops", {...initial, complete: formalized, synthesis_sha256: synthesis}, []],
    ["candidate without validation cannot review", {...readyForReview, validation_complete: false, validated_candidate_sha256: null, review_candidate_sha256: null}, []],
    ["validated candidate and distinct principal permit review", readyForReview, ["independent_review"]],
    ["active review not duplicated", {...readyForReview, active: ["independent_review"]}, []],
    ["completed review not duplicated", {...readyForReview, complete: [...formalized, "independent_review"]}, []],
    ["cancelled", {...initial, cancelled: true}, []],
    ["baseline from another mission", {...initial, baseline_mission_sha256: other}, []],
    ["missing baseline", {...initial, baseline_complete: false}, []],
    ["duplicate completed stage", {...initial, complete: ["derivation", "derivation"]}, []],
    ["duplicate active stage", {...initial, active: ["derivation", "derivation"]}, []],
    ["overlapping active and complete", {...initial, active: ["derivation"], complete: ["derivation"]}, []],
    ["impossible completed synthesis", {...initial, complete: ["synthesis"], synthesis_sha256: synthesis}, []],
    ["impossible active formalization", {...initial, active: ["formalization"]}, []],
    ["formalization with no selected synthesis", {...readyForReview, synthesis_sha256: null}, []],
    ["stale validated candidate", {...readyForReview, validated_candidate_sha256: other}, []],
    ["stale review candidate", {...readyForReview, review_candidate_sha256: other}, []],
    ["absent review selection", {...readyForReview, review_candidate_sha256: null}, []],
    ["same controlling author", {...readyForReview, proposed_reviewer_principal: "project:author"}, []],
    ["same controlling coauthor", {...readyForReview, proposed_reviewer_principal: "project:coauthor"}, []],
    ["unattributed candidate", {...readyForReview, candidate_author_principals: []}, []],
    ["empty reviewer identity", {...readyForReview, proposed_reviewer_principal: ""}, []],
    ["unknown role fails closed", {...initial, complete: ["unknown" as DeltaRole]}, []],
    ["bad digest fails closed", {...initial, mission_sha256: "mission"}, []],
    ["unbound validated digest", {...initial, validation_complete: false, validated_candidate_sha256: candidate}, []],
  ];
  for (const [name, progress, expected] of cases) test(name, () => {
    expect(readyDeltaRoles(progress)).toEqual(expected);
  });
});
