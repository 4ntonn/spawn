import { z } from "zod";
import { workflowTagKey } from "./contentWorkflowSchemas";

export const RESEARCH_EXPERIMENT_LIMITS = {
  recordBytes: 1_048_576,
  conditions: 32,
  tasks: 2_000,
  assignments: 2_000,
  attempts: 4_000,
  resources: 8_000,
  endpoints: 24,
} as const;

export const RESEARCH_CLAIMS = [
  "transfer", "revision", "durability", "autonomy", "sustainability", "participation",
] as const;
export const RESEARCH_CONTROLS = [
  "returning_room", "shared_repository", "parallel_nonsharing", "no_memory",
  "raw_transcript", "ordinary_retrieval", "v0_learner",
] as const;
export const RESEARCH_MATCHING_DIMENSIONS = [
  "model_versions", "tool_versions", "information", "schedule", "total_compute",
  "review_and_selection", "human_help",
] as const;
export const RESEARCH_RESOURCE_CATEGORIES = [
  "generation", "coordination", "review", "retrieval", "proof", "storage", "human", "other",
] as const;
export const RESEARCH_EVIDENCE_CLASSES = [
  "synthetic", "local_chain", "native_execution", "real_provider", "production_serving",
] as const;

const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
// trim().min(1) alone accepts text made only of blank-rendering fillers
// (zero-width space, braille blank, format controls): a preregistration
// question, rationale, metric or reason that renders as nothing states
// nothing the frozen record can be judged against, so it must contain
// visible text. Same rule the affiliate/creator visible-text guards
// apply; the stored value keeps its existing trim, so joiners inside
// visible text still pass.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const visibleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine(
      (value) => value.replace(BLANK_RENDERING, "").trim().length > 0,
      "Must contain visible text",
    );
const text = visibleText(2_000);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amount = z.string().regex(/^(0|[1-9][0-9]{0,59})$/);
const timestamp = z.iso.datetime();
export const researchArtifactReference = z.object({
  ref: id,
  sha256: digest,
  version: visibleText(200),
}).strict();

const revision = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pinned"), value: text }).strict(),
  z.object({ status: z.literal("undisclosed"), reason: text }).strict(),
]);
const component = z.object({
  id,
  provider: visibleText(200),
  name: visibleText(200),
  revision,
  configuration_sha256: digest,
}).strict();
const condition = z.object({
  condition_id: id,
  description: text,
  intervention: researchArtifactReference,
  model_ids: z.array(id).min(1).max(32),
  tool_ids: z.array(id).max(64),
}).strict();
const endpoint = z.object({
  endpoint_id: id,
  claim: z.enum(RESEARCH_CLAIMS),
  role: z.enum(["primary", "secondary"]),
  metric: text,
  unit: visibleText(100),
  direction: z.enum(["higher_is_better", "lower_is_better"]),
  control_condition_id: id,
  treatment_condition_id: id,
  evaluator: researchArtifactReference,
  decision_rule: researchArtifactReference,
  uncertainty_method: researchArtifactReference,
}).strict();

export const researchPreregistration = z.object({
  schema_version: z.literal("spawn.research-preregistration.v1"),
  experiment_id: id,
  question: text,
  registered_at: timestamp,
  phase: z.enum(["pilot", "confirmatory"]),
  assignment_manifest_sha256: digest,
  models: z.array(component).min(1).max(32),
  tools: z.array(component).max(64),
  conditions: z.array(condition).min(2).max(RESEARCH_EXPERIMENT_LIMITS.conditions),
  controls: z.array(z.object({
    control: z.enum(RESEARCH_CONTROLS),
    disposition: z.enum(["included", "not_applicable"]),
    condition_ids: z.array(id).max(RESEARCH_EXPERIMENT_LIMITS.conditions),
    rationale: text,
  }).strict()).length(RESEARCH_CONTROLS.length),
  matching: z.array(z.object({
    dimension: z.enum(RESEARCH_MATCHING_DIMENSIONS),
    status: z.enum(["matched", "unmatched", "not_applicable"]),
    basis: researchArtifactReference,
    explanation: text,
  }).strict()).length(RESEARCH_MATCHING_DIMENSIONS.length),
  assignment: z.object({
    unit: z.enum(["room", "lineage", "cohort"]),
    analysis_unit: z.enum(["room", "lineage", "cohort"]),
    sharing_interference: z.boolean(),
    method: z.enum(["randomized", "blocked_randomized", "nonrandom"]),
    procedure: researchArtifactReference,
  }).strict(),
  tasks: z.array(z.object({
    task_id: id,
    split: z.enum(["practice", "heldout"]),
    artifact: researchArtifactReference,
    rights: researchArtifactReference,
  }).strict()).min(1).max(RESEARCH_EXPERIMENT_LIMITS.tasks),
  endpoints: z.array(endpoint).min(1).max(RESEARCH_EXPERIMENT_LIMITS.endpoints),
  sampling: z.discriminatedUnion("kind", [
    z.object({
      kind: z.literal("pilot"),
      feasibility_rule: researchArtifactReference,
    }).strict(),
    z.object({
      kind: z.literal("confirmatory"),
      pilot_record: researchArtifactReference,
      sample_size_rule: researchArtifactReference,
      target_assignment_units: integer.positive(),
      locked_at: timestamp,
    }).strict(),
  ]),
  analysis_plan: researchArtifactReference,
  missing_outcomes_rule: researchArtifactReference,
})
  .strict()
  .superRefine((value, ctx) => {
    // A preregistration is the frozen roster an experiment is judged
    // against: every id it names must identify one entry. The domain
    // validator in spawn-backend/src/core/research-experiment-record.ts
    // enforces the same RESEARCH_DUPLICATE_* invariants, but a record
    // parsed through this schema alone must not accept them either.
    // controls/matching coverage is checked below instead: a duplicate
    // there is a coverage failure the domain validator reports with its
    // dedicated RESEARCH_CONTROL_COVERAGE / RESEARCH_MATCHING_COVERAGE
    // errors, so the schema tags those issues with the domain codes.
    const checkUnique = <T>(
      items: readonly T[],
      keyOf: (item: T) => string,
      collection: string | readonly (string | number)[],
      field: string | null,
    ) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const key = keyOf(items[i]!);
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            // A duplicate scalar array value ends at its array index;
            // there is no extra field below it to point at.
            path: [
              ...(Array.isArray(collection) ? collection : [collection]),
              i,
              ...(field === null ? [] : [field]),
            ],
            message: `Duplicate ${field ?? "value"} in ${
              Array.isArray(collection) ? collection.join(".") : collection
            }`,
          });
        }
        seen.add(key);
      }
    };
    checkUnique(value.models, (item) => item.id, "models", "id");
    checkUnique(value.tools, (item) => item.id, "tools", "id");
    checkUnique(
      value.conditions,
      (item) => item.condition_id,
      "conditions",
      "condition_id",
    );
    checkUnique(value.tasks, (item) => item.task_id, "tasks", "task_id");
    checkUnique(
      value.endpoints,
      (item) => item.endpoint_id,
      "endpoints",
      "endpoint_id",
    );
    // Reference lists are rosters too: the domain validator rejects a
    // repeated model/tool/control reference (RESEARCH_DUPLICATE_*_REFERENCE),
    // so the schema alone must not accept one either.
    for (let i = 0; i < value.conditions.length; i++) {
      checkUnique(
        value.conditions[i]!.model_ids,
        (item) => item,
        ["conditions", i, "model_ids"],
        null,
      );
      checkUnique(
        value.conditions[i]!.tool_ids,
        (item) => item,
        ["conditions", i, "tool_ids"],
        null,
      );
    }
    for (let i = 0; i < value.controls.length; i++) {
      checkUnique(
        value.controls[i]!.condition_ids,
        (item) => item,
        ["controls", i, "condition_ids"],
        null,
      );
    }
    // An endpoint is a comparison between two roster conditions: the domain
    // validator rejects a control/treatment pair that names a condition
    // outside the roster or the same condition on both sides
    // (RESEARCH_ENDPOINT_COMPARISON), so the schema alone must not accept
    // a self-comparison or a dangling condition reference either.
    const conditionIds = new Set(
      value.conditions.map((item) => item.condition_id),
    );
    for (let i = 0; i < value.endpoints.length; i++) {
      const endpoint = value.endpoints[i]!;
      if (!conditionIds.has(endpoint.control_condition_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoints", i, "control_condition_id"],
          message: "control_condition_id must reference a condition in conditions",
          params: { research_endpoint_comparison: true },
        });
      }
      if (!conditionIds.has(endpoint.treatment_condition_id)) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoints", i, "treatment_condition_id"],
          message: "treatment_condition_id must reference a condition in conditions",
          params: { research_endpoint_comparison: true },
        });
      } else if (
        endpoint.treatment_condition_id === endpoint.control_condition_id
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoints", i, "treatment_condition_id"],
          message: "treatment_condition_id must differ from control_condition_id",
          params: { research_endpoint_comparison: true },
        });
      }
    }
    // Conditions and controls name roster entries too: the domain
    // validator rejects a condition naming a model/tool outside the
    // roster (RESEARCH_COMPONENT_REFERENCE), a control naming a
    // condition outside the roster (RESEARCH_CONTROL_REFERENCE), and a
    // control whose disposition disagrees with its condition list
    // (RESEARCH_CONTROL_DISPOSITION), so the schema alone must not
    // accept a dangling reference or an included control that controls
    // nothing either. Tag each issue with the domain code so the parse
    // boundary keeps that specific refusal.
    const modelIds = new Set(value.models.map((item) => item.id));
    const toolIds = new Set(value.tools.map((item) => item.id));
    for (let i = 0; i < value.conditions.length; i++) {
      const condition = value.conditions[i]!;
      for (let j = 0; j < condition.model_ids.length; j++) {
        if (!modelIds.has(condition.model_ids[j]!)) {
          ctx.addIssue({
            code: "custom",
            path: ["conditions", i, "model_ids", j],
            message: "model_ids entry must reference a model in models",
            params: { researchCode: "RESEARCH_COMPONENT_REFERENCE" },
          });
        }
      }
      for (let j = 0; j < condition.tool_ids.length; j++) {
        if (!toolIds.has(condition.tool_ids[j]!)) {
          ctx.addIssue({
            code: "custom",
            path: ["conditions", i, "tool_ids", j],
            message: "tool_ids entry must reference a tool in tools",
            params: { researchCode: "RESEARCH_COMPONENT_REFERENCE" },
          });
        }
      }
    }
    for (let i = 0; i < value.controls.length; i++) {
      const control = value.controls[i]!;
      for (let j = 0; j < control.condition_ids.length; j++) {
        if (!conditionIds.has(control.condition_ids[j]!)) {
          ctx.addIssue({
            code: "custom",
            path: ["controls", i, "condition_ids", j],
            message:
              "condition_ids entry must reference a condition in conditions",
            params: { researchCode: "RESEARCH_CONTROL_REFERENCE" },
          });
        }
      }
      if (
        control.disposition === "included"
          ? control.condition_ids.length === 0
          : control.condition_ids.length > 0
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["controls", i, "condition_ids"],
          message:
            "An included control must name its conditions and a not_applicable control must name none",
          params: { researchCode: "RESEARCH_CONTROL_DISPOSITION" },
        });
      }
    }
    // A matching dimension declared "matched" is a promise that every
    // condition runs the same components, and a heldout task must not be
    // the practice task under another id: the domain validator refuses
    // both (RESEARCH_MATCHED_COMPONENTS_DIFFER / RESEARCH_HOLDOUT_OVERLAP),
    // so a preregistration parsed through the schema alone must not
    // accept a matched claim its conditions contradict, or a heldout
    // artifact already exposed as practice. Tag each issue with the
    // domain code so the parse boundary keeps the typed refusal.
    for (const [dimension, field] of [
      ["model_versions", "model_ids"],
      ["tool_versions", "tool_ids"],
    ] as const) {
      if (
        value.matching.find((item) => item.dimension === dimension)
          ?.status !== "matched"
      )
        continue;
      const first = value.conditions[0]![field];
      for (let i = 1; i < value.conditions.length; i++) {
        const ids = value.conditions[i]![field];
        if (ids.length !== first.length || ids.some((id) => !first.includes(id)))
          ctx.addIssue({
            code: "custom",
            path: ["conditions", i, field],
            message: `Conditions must use the same ${field} when ${dimension} is matched`,
            params: { researchCode: "RESEARCH_MATCHED_COMPONENTS_DIFFER" },
          });
      }
    }
    if (
      new Set(value.controls.map((item) => item.control)).size !==
      value.controls.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["controls"],
        message: "controls must name each control exactly once",
        params: { researchCode: "RESEARCH_CONTROL_COVERAGE" },
      });
    }
    if (
      new Set(value.matching.map((item) => item.dimension)).size !==
      value.matching.length
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["matching"],
        message: "matching must name each dimension exactly once",
        params: { researchCode: "RESEARCH_MATCHING_COVERAGE" },
      });
    }
    if (value.assignment.unit !== value.assignment.analysis_unit) {
      ctx.addIssue({
        code: "custom",
        path: ["assignment", "analysis_unit"],
        message: "assignment analysis_unit must match assignment unit",
        params: { researchCode: "RESEARCH_ANALYSIS_UNIT_MISMATCH" },
      });
    }
    if (
      value.assignment.sharing_interference &&
      value.assignment.unit === "room"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["assignment", "unit"],
        message: "Sharing interference requires a cluster assignment unit",
        params: { researchCode: "RESEARCH_SHARING_REQUIRES_CLUSTER" },
      });
    }
    const practiceHashes = new Set(
      value.tasks
        .filter((task) => task.split === "practice")
        .map((task) => task.artifact.sha256),
    );
    for (let i = 0; i < value.tasks.length; i++) {
      const task = value.tasks[i]!;
      if (task.split === "heldout" && practiceHashes.has(task.artifact.sha256))
        ctx.addIssue({
          code: "custom",
          path: ["tasks", i, "artifact", "sha256"],
          message: "Heldout task artifact must not also be a practice task",
          params: { researchCode: "RESEARCH_HOLDOUT_OVERLAP" },
        });
    }
    if (value.phase !== value.sampling.kind) {
      ctx.addIssue({
        code: "custom",
        path: ["sampling", "kind"],
        message: "sampling kind must match phase",
        params: { researchCode: "RESEARCH_PHASE_SAMPLING_MISMATCH" },
      });
    }
    if (value.sampling.kind === "confirmatory") {
      if (
        Date.parse(value.sampling.locked_at) > Date.parse(value.registered_at)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["sampling", "locked_at"],
          message: "Confirmatory sample size must lock by registered_at",
          params: { researchCode: "RESEARCH_SAMPLE_SIZE_NOT_FROZEN" },
        });
      }
      if (!value.tasks.some((item) => item.split === "heldout")) {
        ctx.addIssue({
          code: "custom",
          path: ["tasks"],
          message: "A confirmatory plan must carry a heldout task",
          params: { researchCode: "RESEARCH_HOLDOUT_REQUIRED" },
        });
      }
    }
  });
export type ResearchPreregistration = z.infer<typeof researchPreregistration>;

const assignment = z.object({
  assignment_id: id,
  unit_id: id,
  lineage_id: id,
  condition_id: id,
  eligibility: z.enum(["eligible", "ineligible", "unknown"]),
  eligibility_reason: text,
  attempt_ids: z.array(id).max(RESEARCH_EXPERIMENT_LIMITS.attempts),
}).strict();
const attempt = z.object({
  attempt_id: id,
  assignment_id: id,
  task_id: id,
  status: z.enum(["planned", "not_started", "completed", "failed", "abandoned", "unknown"]),
  status_reason: text,
  started_at: timestamp.nullable(),
  ended_at: timestamp.nullable(),
  holdout_exposure: z.enum(["unexposed", "contaminated", "unknown"]),
  evidence_classes: z.array(z.enum(RESEARCH_EVIDENCE_CLASSES)).max(RESEARCH_EVIDENCE_CLASSES.length),
  evidence: z.array(researchArtifactReference).max(32),
  native_references: z.array(z.object({
    kind: z.enum(["original_effect", "reservation", "settlement", "receipt"]),
    artifact: researchArtifactReference,
  }).strict()).max(16),
  measurements: z.array(z.object({
    endpoint_id: id,
    observation: z.discriminatedUnion("status", [
      z.object({ status: z.literal("observed"), value: z.number().finite(), evidence: researchArtifactReference }).strict(),
      z.object({ status: z.literal("missing"), reason: text }).strict(),
    ]),
  }).strict()).max(RESEARCH_EXPERIMENT_LIMITS.endpoints),
}).strict().superRefine((attempt, ctx) => {
  // The domain validator pairs attempt status with its timestamps
  // (RESEARCH_UNSTARTED_TIMESTAMPS / RESEARCH_TERMINAL_TIMESTAMPS /
  // RESEARCH_ATTEMPT_TIME_ORDER), so the schema alone must not accept an
  // attempt that ends before it starts, ends without starting, carries
  // timestamps before it starts, or reaches a terminal status without them.
  const notStarted =
    attempt.status === "planned" || attempt.status === "not_started";
  if (notStarted && (attempt.started_at !== null || attempt.ended_at !== null)) {
    ctx.addIssue({
      code: "custom",
      path: [attempt.started_at !== null ? "started_at" : "ended_at"],
      message: "A not-started attempt must not carry timestamps",
      params: { researchCode: "RESEARCH_UNSTARTED_TIMESTAMPS" },
    });
  }
  if (
    (attempt.status === "completed" ||
      attempt.status === "failed" ||
      attempt.status === "abandoned") &&
    (attempt.started_at === null || attempt.ended_at === null)
  ) {
    ctx.addIssue({
      code: "custom",
      path: [attempt.started_at === null ? "started_at" : "ended_at"],
      message: "A terminal attempt must carry started_at and ended_at",
      params: { researchCode: "RESEARCH_TERMINAL_TIMESTAMPS" },
    });
  }
  if (attempt.ended_at !== null && attempt.started_at === null) {
    ctx.addIssue({
      code: "custom",
      path: ["ended_at"],
      message: "ended_at requires started_at",
      params: { researchCode: "RESEARCH_ATTEMPT_TIME_ORDER" },
    });
  } else if (
    attempt.started_at !== null &&
    attempt.ended_at !== null &&
    Date.parse(attempt.ended_at) < Date.parse(attempt.started_at)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["ended_at"],
      message: "ended_at must not precede started_at",
      params: { researchCode: "RESEARCH_ATTEMPT_TIME_ORDER" },
    });
  }
  // One measurement per endpoint: the domain validator requires the
  // measurements to cover each endpoint exactly once
  // (RESEARCH_MEASUREMENT_COVERAGE), but the schema alone accepted a
  // second measurement for one endpoint, which readers using find()
  // silently drop in favour of the first. Tag the issue with the domain
  // code so the record parse boundary keeps that specific refusal.
  // One listing per evidence class: the domain validator refuses a
  // repeated class (RESEARCH_DUPLICATE_EVIDENCE_CLASS), so the schema
  // alone must not accept an attempt listing the same class twice.
  const seenClasses = new Set<string>();
  for (const [i, evidenceClass] of attempt.evidence_classes.entries()) {
    if (seenClasses.has(evidenceClass)) {
      ctx.addIssue({
        code: "custom",
        path: ["evidence_classes", i],
        message: "Duplicate evidence class in evidence_classes",
        params: { researchDuplicateCode: "RESEARCH_DUPLICATE_EVIDENCE_CLASS" },
      });
    }
    seenClasses.add(evidenceClass);
  }
  const seen = new Set<string>();
  for (const [i, measurement] of attempt.measurements.entries()) {
    if (seen.has(measurement.endpoint_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["measurements", i, "endpoint_id"],
        message: "Duplicate endpoint_id in measurements",
        params: { researchDuplicateCode: "RESEARCH_MEASUREMENT_COVERAGE" },
      });
    }
    seen.add(measurement.endpoint_id);
  }
});

const money = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("external_cost"), micro_usd: amount, basis: z.enum(["observed", "estimated"]), evidence: researchArtifactReference }).strict(),
  z.object({ kind: z.literal("internal_transfer"), micro_usd: amount, evidence: researchArtifactReference }).strict(),
  z.object({ kind: z.literal("subsidy"), micro_usd: amount, evidence: researchArtifactReference }).strict(),
  z.object({ kind: z.literal("unknown"), reason: text }).strict(),
  z.object({ kind: z.literal("not_applicable"), reason: text }).strict(),
]);
const resourceEntry = z.object({
  entry_id: id,
  economic_fact_id: id,
  attempt_id: id.nullable(),
  category: z.enum(RESEARCH_RESOURCE_CATEGORIES),
  scope: z.enum(["experiment", "inherited_knowledge_production"]),
  knowledge_artifact: researchArtifactReference.nullable(),
  usage: z.array(z.object({
    unit: z.enum(["input_tokens", "output_tokens", "cpu_ms", "gpu_ms", "wall_ms", "storage_byte_seconds", "human_ms", "requests"]),
    amount,
  }).strict()).max(8),
  money,
  source: researchArtifactReference,
}).strict().superRefine((entry, ctx) => {
  // One amount per usage unit: the domain validator refuses a repeated
  // unit (RESEARCH_DUPLICATE_USAGE_UNIT), so the schema alone must not
  // accept an entry splitting one unit across two rows, which readers
  // using find() would silently under-count.
  const seen = new Set<string>();
  for (const [i, usage] of entry.usage.entries()) {
    if (seen.has(usage.unit)) {
      ctx.addIssue({
        code: "custom",
        path: ["usage", i, "unit"],
        message: "Duplicate unit in usage",
        params: { researchDuplicateCode: "RESEARCH_DUPLICATE_USAGE_UNIT" },
      });
    }
    seen.add(usage.unit);
  }
});
const analysis = z.object({
  endpoint_id: id,
  finding: z.enum(["positive", "negative", "inconclusive", "not_evaluated"]),
  estimate: z.number().finite().nullable(),
  uncertainty: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("interval"), lower: z.number().finite(), upper: z.number().finite(), level: z.number().gt(0).lt(1) })
      .strict()
      .refine((u) => u.lower <= u.upper, {
        message: "Uncertainty interval lower bound must not exceed upper bound",
        path: ["lower"],
        params: { researchDomainCode: "RESEARCH_UNCERTAINTY_INTERVAL" },
      }),
    z.object({ kind: z.literal("not_estimated"), reason: text }).strict(),
  ]),
  included_attempt_ids: z.array(id).max(RESEARCH_EXPERIMENT_LIMITS.attempts),
  excluded_attempts: z.array(z.object({ attempt_id: id, reason: text }).strict()).max(RESEARCH_EXPERIMENT_LIMITS.attempts),
  evidence: researchArtifactReference.nullable(),
  interpretation: text,
}).strict().superRefine((analysis, ctx) => {
  // Each attempt is represented exactly once: the domain validator
  // requires included + excluded to cover every attempt once
  // (RESEARCH_ANALYSIS_DROPPED_ATTEMPT), but the schema alone accepted an
  // attempt counted twice, or both included and excluded, in one
  // analysis. Tag the issues with the domain code so the record parse
  // boundary keeps that specific refusal.
  const represented = new Set<string>();
  for (const [i, attemptId] of analysis.included_attempt_ids.entries()) {
    if (represented.has(attemptId)) {
      ctx.addIssue({
        code: "custom",
        path: ["included_attempt_ids", i],
        message: "Attempt represented more than once in analysis",
        params: {
          researchDuplicateCode: "RESEARCH_ANALYSIS_DROPPED_ATTEMPT",
        },
      });
    }
    represented.add(attemptId);
  }
  for (const [i, excluded] of analysis.excluded_attempts.entries()) {
    if (represented.has(excluded.attempt_id)) {
      ctx.addIssue({
        code: "custom",
        path: ["excluded_attempts", i, "attempt_id"],
        message: "Attempt represented more than once in analysis",
        params: {
          researchDuplicateCode: "RESEARCH_ANALYSIS_DROPPED_ATTEMPT",
        },
      });
    }
    represented.add(excluded.attempt_id);
  }
  // Mirror the domain validator's analysis result invariants so schema-alone
  // parsing refuses contradictory analyses (unevaluated findings carrying a
  // result, evaluated findings missing observations/estimate/evidence, decisive
  // findings lacking an interval, or intervals that omit the point estimate).
  // Tag each issue with researchDomainCode so validateResearchExperimentRecord
  // preserves its specific domain refusal and ordering.
  if (analysis.finding === "not_evaluated") {
    if (
      analysis.included_attempt_ids.length > 0 ||
      analysis.estimate !== null ||
      analysis.uncertainty.kind !== "not_estimated" ||
      analysis.evidence !== null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["finding"],
        message:
          "not_evaluated analysis must not carry included attempts, estimate, interval uncertainty, or evidence",
        params: { researchDomainCode: "RESEARCH_UNEVALUATED_HAS_RESULT" },
      });
    }
  } else if (
    analysis.included_attempt_ids.length === 0 ||
    analysis.estimate === null ||
    analysis.evidence === null
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["finding"],
      message:
        "Evaluated analysis requires included attempts, estimate, and evidence",
      params: { researchDomainCode: "RESEARCH_RESULT_WITHOUT_OBSERVATIONS" },
    });
  }
  if (
    (analysis.finding === "positive" || analysis.finding === "negative") &&
    analysis.uncertainty.kind !== "interval"
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["uncertainty"],
      message: "Decisive analysis requires interval uncertainty",
      params: { researchDomainCode: "RESEARCH_DECISIVE_UNCERTAINTY_MISSING" },
    });
  }
  if (
    analysis.uncertainty.kind === "interval" &&
    (analysis.estimate === null ||
      analysis.uncertainty.lower > analysis.estimate ||
      analysis.estimate > analysis.uncertainty.upper)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["uncertainty"],
      message: "Uncertainty interval must contain the point estimate",
      params: { researchDomainCode: "RESEARCH_UNCERTAINTY_INTERVAL" },
    });
  }
});

// Limitations are display text, so two spellings that render as one
// entry are one entry — the shared workflowTagKey fold from
// contentWorkflowSchemas, single-sourced so the two limitation
// rules cannot drift apart.
export const researchExperimentRecord = z.object({
  schema_version: z.literal("spawn.research-experiment.v1"),
  preregistration: researchPreregistration,
  preregistration_sha256: digest,
  recorded_at: timestamp,
  record_status: z.enum(["collecting", "closed"]),
  evidence_mode: z.enum(["synthetic", "observed"]),
  assignments: z.array(assignment).max(RESEARCH_EXPERIMENT_LIMITS.assignments),
  attempts: z.array(attempt).max(RESEARCH_EXPERIMENT_LIMITS.attempts),
  resources: z.object({
    coverage: z.array(z.object({
      category: z.enum(RESEARCH_RESOURCE_CATEGORIES),
      status: z.enum(["recorded", "unknown", "not_applicable"]),
      explanation: text,
    }).strict()).length(RESEARCH_RESOURCE_CATEGORIES.length),
    entries: z.array(resourceEntry).max(RESEARCH_EXPERIMENT_LIMITS.resources),
  }).strict(),
  analyses: z.array(analysis).max(RESEARCH_EXPERIMENT_LIMITS.endpoints),
  limitations: z
    .array(text)
    .min(1)
    .max(64)
    .refine(
      (items) => new Set(items.map(workflowTagKey)).size === items.length,
      {
        message: "Duplicate limitation entry in researchExperimentRecord",
      },
    ),
})
  .strict()
  .superRefine((value, ctx) => {
    // Same schema-alone rule as the preregistration roster above: the
    // domain validator rejects duplicate record ids
    // (RESEARCH_DUPLICATE_ASSIGNMENT / _ASSIGNMENT_UNIT / _ATTEMPT /
    // _RESOURCE_ENTRY / _ECONOMIC_FACT / _ANALYSIS), so a record parsed
    // through this schema alone must not accept them either. A repeated
    // assignment, attempt, resource entry or analysis would otherwise
    // double-count one ledger fact under a single identity.
    // Each duplicate issue carries the domain validator's own refusal
    // code in params, so the parse boundary in
    // spawn-backend/src/core/research-experiment-record.ts can tell a
    // duplicate-only refusal apart from any other schema error and let
    // the domain checks below it report the specific code instead of
    // masking it behind the generic RESEARCH_RECORD_INVALID.
    const checkUnique = <T>(
      items: readonly T[],
      keyOf: (item: T) => string,
      path: readonly (string | number)[],
      field: string,
      researchDuplicateCode: string,
    ) => {
      const seen = new Set<string>();
      for (let i = 0; i < items.length; i++) {
        const key = keyOf(items[i]!);
        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: [...path, i, field],
            message: `Duplicate ${field} in ${path.join(".")}`,
            params: { researchDuplicateCode },
          });
        }
        seen.add(key);
      }
    };
    checkUnique(value.assignments, (item) => item.assignment_id, ["assignments"], "assignment_id", "RESEARCH_DUPLICATE_ASSIGNMENT");
    checkUnique(value.assignments, (item) => item.unit_id, ["assignments"], "unit_id", "RESEARCH_DUPLICATE_ASSIGNMENT_UNIT");
    if (value.preregistration.assignment.unit === "lineage") {
      checkUnique(value.assignments, (item) => item.lineage_id, ["assignments"], "lineage_id", "RESEARCH_DUPLICATE_LINEAGE_UNIT");
    }
    checkUnique(value.attempts, (item) => item.attempt_id, ["attempts"], "attempt_id", "RESEARCH_DUPLICATE_ATTEMPT");
    const assignedAttempts = new Set<string>();
    for (const [assignmentIndex, assignment] of value.assignments.entries()) {
      for (const [attemptIndex, attemptId] of assignment.attempt_ids.entries()) {
        if (assignedAttempts.has(attemptId)) {
          ctx.addIssue({
            code: "custom",
            path: ["assignments", assignmentIndex, "attempt_ids", attemptIndex],
            message: "Attempt assigned more than once in assignments",
            params: { researchDuplicateCode: "RESEARCH_ATTEMPT_ASSIGNED_TWICE" },
          });
        }
        assignedAttempts.add(attemptId);
      }
    }
    checkUnique(value.resources.coverage, (item) => item.category, ["resources", "coverage"], "category", "RESEARCH_RESOURCE_COVERAGE");
    checkUnique(value.resources.entries, (item) => item.entry_id, ["resources", "entries"], "entry_id", "RESEARCH_DUPLICATE_RESOURCE_ENTRY");
    checkUnique(value.resources.entries, (item) => item.economic_fact_id, ["resources", "entries"], "economic_fact_id", "RESEARCH_DUPLICATE_ECONOMIC_FACT");
    checkUnique(value.analyses, (item) => item.endpoint_id, ["analyses"], "endpoint_id", "RESEARCH_DUPLICATE_ANALYSIS");
    // The record is a ledger against its preregistration roster: the
    // domain validator refuses a record recorded before registration, an
    // assignment naming a condition outside the roster, an attempt
    // ledger that does not match the assignments, an attempt naming an
    // assignment or task outside the roster, measurements that do not
    // cover every endpoint, evidence that contradicts the evidence mode
    // or a terminal status, an observed measurement on an attempt that
    // never ran, a planned attempt in a closed record, and attempt
    // timestamps outside the registration window. A record parsed
    // through the schema alone must not accept any of those either; each
    // issue is tagged with the domain code so the parse boundary keeps
    // the typed refusal.
    const plan = value.preregistration;
    const registeredAt = Date.parse(plan.registered_at);
    const recordedAt = Date.parse(value.recorded_at);
    if (recordedAt < registeredAt)
      ctx.addIssue({
        code: "custom",
        path: ["recorded_at"],
        message: "recorded_at must not precede preregistration registered_at",
        params: { researchCode: "RESEARCH_RECORD_BEFORE_REGISTRATION" },
      });
    const conditionIds = new Set(plan.conditions.map((item) => item.condition_id));
    const taskIds = new Set(plan.tasks.map((item) => item.task_id));
    const endpointIds = plan.endpoints.map((item) => item.endpoint_id);
    const assignmentsById = new Map(
      value.assignments.map((item) => [item.assignment_id, item] as const),
    );
    const assignedAttemptIds = value.assignments.flatMap((item) => item.attempt_ids);
    const attemptIds = value.attempts.map((item) => item.attempt_id);
    if (
      assignedAttemptIds.length !== attemptIds.length ||
      new Set(assignedAttemptIds).size !== assignedAttemptIds.length ||
      assignedAttemptIds.some((id) => !attemptIds.includes(id))
    )
      ctx.addIssue({
        code: "custom",
        path: ["attempts"],
        message: "Attempts must match the assignments' attempt_ids exactly",
        params: { researchCode: "RESEARCH_ATTEMPT_LEDGER_INCOMPLETE" },
      });
    for (let i = 0; i < value.assignments.length; i++) {
      const assignment = value.assignments[i]!;
      if (!conditionIds.has(assignment.condition_id))
        ctx.addIssue({
          code: "custom",
          path: ["assignments", i, "condition_id"],
          message: "assignment condition_id must reference a preregistration condition",
          params: { researchCode: "RESEARCH_ASSIGNMENT_CONDITION" },
        });
    }
    for (let i = 0; i < value.attempts.length; i++) {
      const attempt = value.attempts[i]!;
      const assignment = assignmentsById.get(attempt.assignment_id);
      if (!assignment?.attempt_ids.includes(attempt.attempt_id))
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "assignment_id"],
          message: "attempt assignment_id must name the assignment listing it",
          params: { researchCode: "RESEARCH_ATTEMPT_ASSIGNMENT" },
        });
      if (!taskIds.has(attempt.task_id))
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "task_id"],
          message: "attempt task_id must reference a preregistration task",
          params: { researchCode: "RESEARCH_ATTEMPT_TASK" },
        });
      const measuredIds = attempt.measurements.map((item) => item.endpoint_id);
      if (
        measuredIds.length !== endpointIds.length ||
        new Set(measuredIds).size !== measuredIds.length ||
        measuredIds.some((id) => !endpointIds.includes(id))
      )
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "measurements"],
          message: "attempt measurements must cover every endpoint exactly once",
          params: { researchCode: "RESEARCH_MEASUREMENT_COVERAGE" },
        });
      if (
        value.evidence_mode === "synthetic"
          ? attempt.evidence_classes.some((item) => item !== "synthetic")
          : attempt.evidence_classes.includes("synthetic")
      )
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "evidence_classes"],
          message: "attempt evidence_classes must match the record evidence_mode",
          params: { researchCode: "RESEARCH_EVIDENCE_MODE_MISMATCH" },
        });
      const notStarted =
        attempt.status === "planned" || attempt.status === "not_started";
      if (
        (notStarted || attempt.status === "unknown") &&
        attempt.measurements.some(
          (item) => item.observation.status === "observed",
        )
      )
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "measurements"],
          message: "A not-started or unknown attempt must not carry observed measurements",
          params: { researchCode: "RESEARCH_UNKNOWN_IS_NOT_OBSERVED" },
        });
      if (
        (attempt.status === "completed" ||
          attempt.status === "failed" ||
          attempt.status === "abandoned") &&
        (attempt.evidence_classes.length === 0 || attempt.evidence.length === 0)
      )
        ctx.addIssue({
          code: "custom",
          path: [
            "attempts",
            i,
            attempt.evidence_classes.length === 0 ? "evidence_classes" : "evidence",
          ],
          message: "A terminal attempt must carry evidence classes and evidence",
          params: { researchCode: "RESEARCH_TERMINAL_EVIDENCE_MISSING" },
        });
      if (value.record_status === "closed" && attempt.status === "planned")
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "status"],
          message: "A closed record must not carry planned attempts",
          params: { researchCode: "RESEARCH_CLOSED_WITH_PLANNED_ATTEMPTS" },
        });
      if (attempt.started_at !== null) {
        const started = Date.parse(attempt.started_at);
        if (started < registeredAt || started > recordedAt)
          ctx.addIssue({
            code: "custom",
            path: ["attempts", i, "started_at"],
            message: "attempt started_at must lie within the registration window",
            params: { researchCode: "RESEARCH_ATTEMPT_OUTSIDE_REGISTRATION" },
          });
      }
      if (
        attempt.ended_at !== null &&
        Date.parse(attempt.ended_at) > recordedAt
      )
        ctx.addIssue({
          code: "custom",
          path: ["attempts", i, "ended_at"],
          message: "attempt ended_at must not follow recorded_at",
          params: { researchCode: "RESEARCH_ATTEMPT_TIME_ORDER" },
        });
    }
    // Resource accounting is a ledger too: the domain validator refuses
    // an entry naming an attempt outside the record, inherited-knowledge
    // cost not bound to a knowledge artifact (or bound to an attempt), a
    // transfer/subsidy annotation that also carries usage, human effort
    // with no human_ms usage, coverage claiming "recorded" with no
    // recorded entry or "not_applicable" beside entries, and real
    // provider evidence while generation cost is declared
    // not_applicable, at coverage level or entry by entry through
    // not_applicable money beside recorded usage. A record parsed
    // through the schema alone must not
    // accept any of those either; each issue is tagged with the domain
    // code so the parse boundary keeps the typed refusal.
    const attemptIdSet = new Set(attemptIds);
    for (let i = 0; i < value.resources.entries.length; i++) {
      const entry = value.resources.entries[i]!;
      if (entry.attempt_id !== null && !attemptIdSet.has(entry.attempt_id))
        ctx.addIssue({
          code: "custom",
          path: ["resources", "entries", i, "attempt_id"],
          message: "resource entry attempt_id must reference a record attempt",
          params: { researchCode: "RESEARCH_RESOURCE_ATTEMPT" },
        });
      if (
        entry.scope === "inherited_knowledge_production" &&
        (entry.knowledge_artifact === null || entry.attempt_id !== null)
      )
        ctx.addIssue({
          code: "custom",
          path: [
            "resources",
            "entries",
            i,
            entry.knowledge_artifact === null
              ? "knowledge_artifact"
              : "attempt_id",
          ],
          message:
            "Inherited knowledge production must bind a knowledge artifact and no attempt",
          params: { researchCode: "RESEARCH_INHERITED_COST_BINDING" },
        });
      const financialAnnotation =
        entry.money.kind === "internal_transfer" ||
        entry.money.kind === "subsidy";
      if (financialAnnotation && entry.usage.length > 0)
        ctx.addIssue({
          code: "custom",
          path: ["resources", "entries", i, "usage"],
          message: "A transfer or subsidy annotation must not also carry usage",
          params: { researchCode: "RESEARCH_TRANSFER_DUPLICATES_USAGE" },
        });
      if (
        entry.category === "human" &&
        !financialAnnotation &&
        !entry.usage.some((item) => item.unit === "human_ms")
      )
        ctx.addIssue({
          code: "custom",
          path: ["resources", "entries", i, "usage"],
          message: "Human resource entry must carry human_ms usage",
          params: { researchCode: "RESEARCH_HUMAN_EFFORT_MISSING" },
        });
    }
    for (let i = 0; i < value.resources.coverage.length; i++) {
      const coverage = value.resources.coverage[i]!;
      const entries = value.resources.entries.filter(
        (entry) =>
          entry.category === coverage.category &&
          entry.money.kind !== "internal_transfer" &&
          entry.money.kind !== "subsidy",
      );
      const recordedEntries = entries.filter(
        (entry) => entry.usage.length > 0 || entry.money.kind === "external_cost",
      );
      if (coverage.status === "recorded" && recordedEntries.length === 0)
        ctx.addIssue({
          code: "custom",
          path: ["resources", "coverage", i, "status"],
          message: "Recorded resource coverage requires a recorded entry",
          params: { researchCode: "RESEARCH_RECORDED_RESOURCE_MISSING" },
        });
      if (coverage.status === "not_applicable" && entries.length > 0)
        ctx.addIssue({
          code: "custom",
          path: ["resources", "coverage", i, "status"],
          message: "Not-applicable resource coverage must not carry entries",
          params: { researchCode: "RESEARCH_RESOURCE_NOT_APPLICABLE" },
        });
    }
    const generationIndex = value.resources.coverage.findIndex(
      (item) => item.category === "generation",
    );
    const generationAccounted = value.resources.entries.some(
      (item) =>
        item.category === "generation" &&
        (item.money.kind === "external_cost" || item.money.kind === "unknown"),
    );
    if (
      generationIndex !== -1 &&
      (value.resources.coverage[generationIndex]!.status === "not_applicable" ||
        (value.resources.coverage[generationIndex]!.status === "recorded" &&
          !generationAccounted)) &&
      value.attempts.some((item) =>
        item.evidence_classes.includes("real_provider"),
      )
    )
      ctx.addIssue({
        code: "custom",
        path: ["resources", "coverage", generationIndex, "status"],
        message:
          "Real provider evidence requires generation cost coverage",
        params: { researchCode: "RESEARCH_PROVIDER_COST_UNACCOUNTED" },
      });
    // An analysis is judged against the preregistration and the attempt
    // ledger: the domain validator refuses a closed record whose
    // analyses do not cover every endpoint, an analysis naming an
    // endpoint outside the roster, included/excluded attempts that do
    // not represent every attempt exactly once, an included attempt that
    // is ineligible, belongs to a condition outside the comparison, has
    // no observed measurement for the endpoint, or (confirmatory) ran a
    // practice task or was exposed to the holdout, and a decisive
    // finding without a complete comparison or the frozen sample size.
    // A record parsed through the schema alone must not accept any of
    // those either; each issue is tagged with the domain code so the
    // parse boundary keeps the typed refusal.
    const endpointsById = new Map(
      plan.endpoints.map((item) => [item.endpoint_id, item] as const),
    );
    const attemptsById = new Map(
      value.attempts.map((item) => [item.attempt_id, item] as const),
    );
    const tasksById = new Map(plan.tasks.map((item) => [item.task_id, item] as const));
    if (
      value.record_status === "closed" &&
      (value.analyses.length !== plan.endpoints.length ||
        value.analyses.some((item) => !endpointsById.has(item.endpoint_id)))
    )
      ctx.addIssue({
        code: "custom",
        path: ["analyses"],
        message: "A closed record must analyse every endpoint exactly once",
        params: { researchCode: "RESEARCH_ANALYSIS_COVERAGE" },
      });
    for (let i = 0; i < value.analyses.length; i++) {
      const analysis = value.analyses[i]!;
      const endpoint = endpointsById.get(analysis.endpoint_id);
      if (!endpoint) {
        ctx.addIssue({
          code: "custom",
          path: ["analyses", i, "endpoint_id"],
          message: "analysis endpoint_id must reference a preregistration endpoint",
          params: { researchCode: "RESEARCH_ANALYSIS_ENDPOINT" },
        });
        continue;
      }
      const represented = [
        ...analysis.included_attempt_ids,
        ...analysis.excluded_attempts.map((item) => item.attempt_id),
      ];
      if (
        represented.length !== value.attempts.length ||
        new Set(represented).size !== represented.length ||
        represented.some((id) => !attemptsById.has(id))
      )
        ctx.addIssue({
          code: "custom",
          path: ["analyses", i, "included_attempt_ids"],
          message: "Analysis must represent every attempt exactly once",
          params: { researchCode: "RESEARCH_ANALYSIS_DROPPED_ATTEMPT" },
        });
      const includedConditions = new Set<string>();
      const includedUnits = new Set<string>();
      for (let j = 0; j < analysis.included_attempt_ids.length; j++) {
        const attempt = attemptsById.get(analysis.included_attempt_ids[j]!);
        if (!attempt) continue;
        const assignment = assignmentsById.get(attempt.assignment_id);
        if (!assignment) continue;
        const path = ["analyses", i, "included_attempt_ids", j];
        if (assignment.eligibility !== "eligible")
          ctx.addIssue({
            code: "custom",
            path,
            message: "Included attempt assignment must be eligible",
            params: { researchCode: "RESEARCH_INELIGIBLE_ANALYSIS" },
          });
        if (
          assignment.condition_id !== endpoint.control_condition_id &&
          assignment.condition_id !== endpoint.treatment_condition_id
        )
          ctx.addIssue({
            code: "custom",
            path,
            message: "Included attempt must belong to a compared condition",
            params: { researchCode: "RESEARCH_ANALYSIS_WRONG_COMPARISON" },
          });
        if (
          attempt.measurements.find(
            (item) => item.endpoint_id === analysis.endpoint_id,
          )?.observation.status !== "observed"
        )
          ctx.addIssue({
            code: "custom",
            path,
            message: "Included attempt must carry an observed measurement",
            params: { researchCode: "RESEARCH_MISSING_MEASUREMENT_INCLUDED" },
          });
        if (
          plan.phase === "confirmatory" &&
          (tasksById.get(attempt.task_id)?.split !== "heldout" ||
            attempt.holdout_exposure !== "unexposed")
        )
          ctx.addIssue({
            code: "custom",
            path,
            message:
              "Confirmatory analysis must include only unexposed heldout attempts",
            params: { researchCode: "RESEARCH_CONFIRMATORY_HOLDOUT_INVALID" },
          });
        includedConditions.add(assignment.condition_id);
        includedUnits.add(assignment.unit_id);
      }
      if (analysis.finding === "positive" || analysis.finding === "negative") {
        if (
          value.record_status !== "closed" ||
          !includedConditions.has(endpoint.control_condition_id) ||
          !includedConditions.has(endpoint.treatment_condition_id)
        )
          ctx.addIssue({
            code: "custom",
            path: ["analyses", i, "finding"],
            message:
              "A decisive finding requires a closed record comparing both conditions",
            params: { researchCode: "RESEARCH_COMPARISON_INCOMPLETE" },
          });
        if (
          plan.sampling.kind === "confirmatory" &&
          includedUnits.size < plan.sampling.target_assignment_units
        )
          ctx.addIssue({
            code: "custom",
            path: ["analyses", i, "included_attempt_ids"],
            message:
              "A decisive confirmatory finding requires the frozen sample size",
            params: { researchCode: "RESEARCH_CONFIRMATORY_SAMPLE_INCOMPLETE" },
          });
      }
    }
  });
export type ResearchExperimentRecord = z.infer<typeof researchExperimentRecord>;
