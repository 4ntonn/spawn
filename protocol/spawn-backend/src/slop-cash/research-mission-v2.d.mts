export const DELTA_MISSION_PROTOCOL: "spawn.slop-cash.mission-v2";
export const DELTA_STAGES: readonly ["derivation","counterexample","synthesis","formalization","validate","validate_axioms","independent_review"];
export type DeltaStage = typeof DELTA_STAGES[number];
export type DeltaActor = { owner_id:string; project_id:string; room_id:string; room_revision:number; installation_id:string; bot_id:string; grant_epoch:number; delivery_ms:number; controlling_principal:string; grant_sha256:string; capability_sha256:string };
export type DeltaRole = Exclude<DeltaStage,"validate"|"validate_axioms">;
export interface DeltaPlan {
  version:typeof DELTA_MISSION_PROTOCOL; owner_id:string; project_id:string; room_id:string; mission_id:string; mission_revision:number; room_revision:number;work_id:string;work_revision:number;work_sha256:string;
  mission_sha256:string; baseline_sha256:string; baseline_mission_sha256:string; baseline_complete:boolean; target_sha256:string;
  source_binding_sha256:string; mandate_sha256:string; knowledge_release_sha256:string; cancelled:boolean;
  actors:Record<DeltaRole,DeltaActor>;
  checker:{repository:string;repository_id:string;base:string;claim_strength:"conditional"|"unconditional";policy_sha256:string;toolchain_sha256:string;image_sha256:string;dependency_policy_sha256:string;statement_sha256:string;imports_sha256:string;axiom_policy_sha256:string;validate_resource_policy_sha256:string;validate_axioms_resource_policy_sha256:string};
}
export interface DeltaCandidate {
  repository:string;repository_id:string;base:string;head:string;tree:string;source_receipt_sha256:string;files_sha256:string;
  statement_sha256:string;imports_sha256:string;attribution_sha256:string;axiom_policy_sha256:string;claim_strength:"conditional"|"unconditional";claim_kind:"proof"|"counterexample"|"negative";
}
export interface DeltaSelectedRef {stage:DeltaStage;original_key:string;native_id:string;request_sha256:string;release_sha256:string;artifact_sha256:string;native_receipt_sha256:string;selection_sha256:string;outcome:"result"|"negative"|"unknown"}
export interface DeltaRequest {
  version:typeof DELTA_MISSION_PROTOCOL; original_key:string; stage:DeltaStage; plan_sha256:string;mission_sha256:string;mission_id:string;mission_revision:number;owner_id:string;project_id:string;room_id:string;room_revision:number;work_id:string;work_revision:number;work_sha256:string;
  mandate_sha256:string;source_binding_sha256:string;target_sha256:string;baseline_sha256:string;knowledge_release_sha256:string;
  actor:DeltaActor|null;role_profile:unknown;role_brief_sha256:string|null;selected:DeltaSelectedRef[];candidate:DeltaCandidate|null;validation:Record<string,unknown>|null;
}
export interface DeltaValidatorBinding { dependency_sha256:string;resource_profile_sha256:string;qualification_sha256:string;output_schema_sha256:string }
export interface DeltaValidationFacts extends DeltaValidatorBinding {
  candidate_sha256:string;policy_sha256:string;source_receipt_sha256:string;toolchain_sha256:string;image_sha256:string;dependency_policy_sha256:string;resource_policy_sha256:string;statement_sha256:string;imports_sha256:string;axiom_policy_sha256:string;candidate_bytes_verified:boolean;command:string[];
  manifest_sha256:string;runner_receipt_sha256:string;output_sha256:string;log_sha256:string;termination_sha256:string;measured_resources_sha256:string;settlement_sha256:string;checker_evidence_sha256:string;job_id:string;runtime_id:string;
  late_result:boolean;cancelled:boolean;original_settled:boolean;process_tree_empty:boolean;exit_code:number;reason:string;audit_complete?:boolean;admissions_added?:number;axioms?:string[];
}
export interface DeltaSelection {
  release_sha256:string;artifact_sha256:string;native_receipt_sha256:string;outcome:"result"|"negative"|"unknown";controlling_principal?:string;installation_id?:string;grant_epoch?:number;
  candidate?:DeltaCandidate;validation?:DeltaValidationFacts;
  review?:{candidate_sha256:string;validation_pair_sha256:string;target_sha256:string;attribution_sha256:string;claim_strength:DeltaCandidate["claim_strength"];claim_kind:DeltaCandidate["claim_kind"];verdict:"approve"|"reject"|"inconclusive"};
}
export type DeltaOriginal = {state:"absent"} | {state:"unknown"|"active"|"failed"|"cancelled";original_key:string;request_sha256:string;native_id:string} | {state:"selected";original_key:string;request_sha256:string;native_id:string;selection:DeltaSelection};
export interface DeltaMissionPort {
  hash(value:unknown):string;
  readPlan(session:unknown,missionId:string):Promise<DeltaPlan>;
  assertCurrent(session:unknown,request:DeltaRequest,action:"read"|"fresh"):Promise<void>;
  retainIntent(session:unknown,request:DeltaRequest):Promise<string>;
  resolveRoleBrief(session:unknown,request:DeltaRequest):Promise<string>;
  resolveValidationBinding(session:unknown,request:DeltaRequest):Promise<DeltaValidatorBinding>;
  readOriginal(session:unknown,request:DeltaRequest):Promise<DeltaOriginal>;
  ensureOriginal(session:unknown,request:DeltaRequest):Promise<DeltaOriginal>;
}
export interface DeltaMissionProgress {
  state:"blocked"|"waiting"|"bounded_stop"|"awaiting_acceptance";reason:string|null;
  originals:{stage:DeltaStage;original_key:string;state:string;native_id?:string;blocker?:string}[];selected:DeltaSelectedRef[];
  candidate_sha256?:string;validation_pair_sha256?:string;review_receipt_sha256?:string;
}
export function createDeltaMissionDriver(options:{port:DeltaMissionPort;roleProfiles:()=>readonly {role:DeltaRole}[]}):{advance(session:unknown,missionId:string):Promise<DeltaMissionProgress>};
