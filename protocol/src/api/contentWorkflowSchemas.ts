import { z } from "zod";
import { hasVisibleText } from "./visibleText";
import { creatorDefinition } from "./creatorPipelineSchemas";

// A summary may be omitted (empty after trimming stays allowed), but a
// non-empty summary made only of blank-rendering fillers (zero-width,
// Braille blank, NEL, control, interlinear-annotation or Egyptian-format
// characters) renders as no summary at all while storing a value
// distinct from the empty one.
const summaryHasVisibleCharacters = (value: string): boolean =>
  value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, "").trim().length > 0;
const refuseBlankSummary = (
  summary: string,
  ctx: { addIssue: (issue: { code: "custom"; path: string[]; message: string }) => void },
): void => {
  if (summary.length > 0 && !summaryHasVisibleCharacters(summary)) {
    ctx.addIssue({
      code: "custom",
      path: ["summary"],
      message: "Text must contain visible characters",
    });
  }
};

export const CONTENT_WORKFLOW_LIMITS = {
  workflowsPerRoom: 100,
  evaluationsPerRoom: 500,
  evaluationsPerWorkflow: 20,
  recordBytes: 65_536,
  graphBytes: 262_144,
  graphDepth: 24,
  graphValues: 20_000,
  graphNodes: 500,
  graphLinks: 2_000,
  graphIssues: 100,
} as const;
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const score = z.number().int().min(0).max(4);
export const contentWorkflowScores = z
  .object({
    brief_adherence: score,
    visual_quality: score,
    continuity: score,
    technical_delivery: score,
    reusability: score,
  })
  .strict();
export const CONTENT_WORKFLOW_RUBRIC = {
  version: "content-quality-v1",
  dimensions: [
    {
      key: "brief_adherence",
      label: "Brief adherence",
      description:
        "Does the result meet the actual brief and required changes?",
    },
    {
      key: "visual_quality",
      label: "Visual quality",
      description:
        "Check artifacts, composition, lighting and intentional style.",
    },
    {
      key: "continuity",
      label: "Continuity",
      description:
        "Check subject, scene, timing and audio continuity where applicable.",
    },
    {
      key: "technical_delivery",
      label: "Technical delivery",
      description:
        "Check playback, dimensions, duration, crop, captions and audio.",
    },
    {
      key: "reusability",
      label: "Reusability",
      description:
        "Can another run reproduce the intended result with these instructions?",
    },
  ],
  anchors: [
    "Unusable",
    "Major revision",
    "Some revision",
    "Meets brief",
    "Exceeds brief",
  ],
  pass_rule:
    "Every dimension must score at least 3. This is an owner's manual assessment, not provider qualification or mastery.",
} as const;

export const contentWorkflowOutput = z.discriminatedUnion("kind", [
  z
    .object({
      node_id: id,
      kind: z.literal("generated_artifacts"),
      artifact_ids: z
        .array(id)
        .min(1)
        .max(32)
        .refine((ids) => new Set(ids).size === ids.length, {
          message: "Duplicate artifact_id in generated_artifacts",
        }),
    })
    .strict(),
  z
    .object({
      node_id: id,
      kind: z.literal("browser_reported_local"),
      sha256: digest,
    })
    .strict(),
]);
const isoDateTime = z.iso.datetime({ offset: true });
const makeContentWorkflowSource = (timestamp: z.ZodType<string>) => z
  .object({
    run_id: id,
    pipeline_id: id,
    run_revision: revision,
    review_id: id,
    review_hash: digest,
    run_updated_at: timestamp,
    outputs: z
      .array(contentWorkflowOutput)
      .min(1)
      .max(8)
      .refine(
        (outputs) =>
          new Set(outputs.map((output) => output.node_id)).size ===
          outputs.length,
        {
          message: "Duplicate node_id in workflow source outputs",
        },
      )
      // A generated artifact has exactly one producing node (the same
      // invariant creatorRun enforces for completed nodes): the per-output
      // refine only rejects a repeat inside one output, so the same
      // artifact could still be claimed by two different nodes and leave
      // its producer ambiguous. A shared browser-reported digest stays
      // allowed — identical bytes are not a shared identity.
      .refine(
        (outputs) => {
          const claimed = new Set<string>();
          for (const output of outputs) {
            if (output.kind !== "generated_artifacts") continue;
            for (const artifactId of output.artifact_ids) {
              if (claimed.has(artifactId)) return false;
              claimed.add(artifactId);
            }
          }
          return true;
        },
        {
          message:
            "Generated artifact claimed by more than one workflow source output",
        },
      ),
  })
  .strict();
export const contentWorkflowSource = makeContentWorkflowSource(isoDateTime);
const storedContentWorkflowSource = makeContentWorkflowSource(z.string());
export type ContentWorkflowSource = z.infer<typeof contentWorkflowSource>;

// trim().min(1) alone accepts text made only of blank-rendering fillers
// (e.g. U+2800 BRAILLE PATTERN BLANK, Hangul fillers, zero-width joiner,
// control characters, or U+FFF9..U+FFFB / U+13430..U+1343F): they survive
// trimming yet render as nothing, so a name or tag would look empty.
// visibleText validates a stripped copy only; the stored value is unchanged,
// so text mixing fillers with visible characters keeps them.
// Scope: new saves (contentWorkflowEntry, contentWorkflowSaveCommand),
// evaluation text (contentWorkflowEvaluateCommand, contentWorkflowEvaluation),
// Comfy inspection output (comfyGraphInspection), and planner/catalog labels
// (contentWorkflowCatalog) use visibleText; stored workflow and evaluation
// readers stay separate on storedWorkflowTags/storedWorkflowName/
// storedEvaluationNotes, and display-tag equality (workflowTagKey) stays
// separate from opaque-ID equality.
// U+11FF is deliberately not stripped, so it counts as visible.
const visibleText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((value) => value.replace(/[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, "").trim().length > 0, {
      message: "Text must contain visible characters",
    });
// Tags are display labels, so two spellings that render as one tag are
// one tag: composed/decomposed Unicode, a compatibility spelling
// (fullwidth letters, a circled or keycap digit, a vulgar fraction —
// hence NFKC, with the fraction slash U+2044 folded back to "/" and
// the keycap mark U+20E3 stripped), a whitespace run, and embedded
// invisible format characters must not let the same tag sit twice in
// one list (the shot-id and question rules in roomSchemas compare
// after NFC for the same reason). Stored entries keep the previous
// rule below, so a retained entry is not stranded by this write rule.
export const workflowTagKey = (tag: string): string =>
  tag
    // Narrow the fold so different quantities stay different entries:
    // a vulgar fraction directly after a digit is a mixed number
    // (1\u00BD is one and a half, not 11/2), so mark the whole-number
    // boundary NFKC would erase, and a superscript or subscript is not
    // its baseline character (x\u00B2 is not x\u2082 or x2), so mark
    // its position. The private-use marks are stripped from the input
    // first so literal text cannot forge them; a standalone fraction
    // still folds to 1/2. The whole digit may itself be a spelling
    // that folds to the plain digit (circled, keycap, enclosed,
    // mathematical), so the boundary check covers those too.
    .replace(/[\ue000-\ue002]/gu, "")
    .replace(/[\ufeff\u034f]/gu, "")
    .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
    .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
    .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
    .normalize("NFKC")
    // Whitespace controls separate words, so they become a space before
    // the strip below: stripping them first would key "deep\tfried" as
    // "deepfried" instead of "deep fried".
    .replace(/[\t\n\v\f\r\u0085]/gu, " ")
    // Remaining control characters render as nothing (or as a replacement glyph)
    // inside a label, so they are stripped like the invisible format
    // characters, including the interlinear annotation anchors and Egyptian
    // format controls visibleText already treats as invisible (they are not
    // Default_Ignorable, so the property alone misses them); trimming
    // happens after stripping and collapsing, so
    // "hero \u200b" and "\u200b hero" key the same as "hero".
    .replace(
      /[\p{Default_Ignorable_Code_Point}\u2800\u0000-\u001f\u007f-\u009f\uFFF9-\uFFFB\u{13430}-\u{1343F}\u20E3]/gu,
      "",
    )
    .replace(/\s+/gu, " ")
    .trim()
    .normalize("NFKC")
    .replace(/[\u2044\u2215]/gu, "/");
const workflowTags = z
  .array(visibleText(32))
  .max(8)
  .refine(
    (tags) => new Set(tags.map(workflowTagKey)).size === tags.length,
    {
      message: "Duplicate tag",
    },
  );
// The tag rule before #773, as a check only: a stored tag is returned as it
// was stored, so the returned entry keeps its hash and replays.
const storedWorkflowTags = z
  .array(
    z.string().refine((tag) => {
      const length = tag.trim().length;
      return length >= 1 && length <= 32;
    }),
  )
  .max(8);

const storedWorkflowName = z
  .string()
  .refine((value) => {
    const trimmed = value.trim().length;
    return trimmed >= 1 && trimmed <= 100;
  }, { message: "Stored name must trim to 1-100 characters" });
const workflowEntry = (tags: typeof workflowTags | typeof storedWorkflowTags, name: z.ZodType<string>, timestamp: z.ZodType<string>, source: z.ZodType<ContentWorkflowSource>) => z
  .object({
    record_version: z.literal(1),
    workflow_id: id,
    room_id: id,
    name,
    summary: z.string().trim().max(2_000),
    tags,
    definition: creatorDefinition,
    definition_hash: digest,
    source,
    created_at: timestamp,
  })
  .strict()
  .superRefine((entry, ctx) => {
    // Fresh entries refuse a blank-rendering summary; the stored reader
    // (storedWorkflowTags) keeps the trim-only rule so it still replays.
    if (tags === workflowTags) refuseBlankSummary(entry.summary, ctx);
    const nodeKinds = new Map(
      entry.definition.nodes.map((node) => [node.node_id, node.kind] as const),
    );
    for (let i = 0; i < entry.source.outputs.length; i++) {
      const output = entry.source.outputs[i]!;
      const nodeKind = nodeKinds.get(output.node_id);
      if (!nodeKind) {
        ctx.addIssue({
          code: "custom",
          path: ["source", "outputs", i, "node_id"],
          message: "Workflow source output references unknown definition node",
        });
        continue;
      }
      const expectedKind =
        output.kind === "generated_artifacts" ? "generate_video" : "render_clip";
      if (nodeKind !== expectedKind) {
        ctx.addIssue({
          code: "custom",
          path: ["source", "outputs", i, "kind"],
          message: `Output kind ${output.kind} does not match ${nodeKind} node`,
        });
      }
    }
  });
export const contentWorkflowEntry = workflowEntry(workflowTags, visibleText(100), isoDateTime, contentWorkflowSource);
/** Reads an entry that is already stored. Entries saved before the
 * repeated-tag and visible-text rules may repeat a tag or have a
 * blank-rendering name; a new entry must not. Stored tags and names are
 * returned byte for byte. */
export const storedContentWorkflowEntry = workflowEntry(storedWorkflowTags, storedWorkflowName, z.string(), storedContentWorkflowSource);
export type ContentWorkflowEntry = z.infer<typeof contentWorkflowEntry>;
export const contentWorkflowSaveCommand = z
  .object({
    source_run_id: id,
    expected_run_revision: revision,
    expected_room_revision: revision,
    name: visibleText(100),
    summary: z.string().trim().max(2_000),
    tags: workflowTags,
  })
  .strict()
  .superRefine((command, ctx) => refuseBlankSummary(command.summary, ctx));
export const contentWorkflowEvaluateCommand = z
  .object({
    workflow_id: id,
    creator_run_id: id,
    expected_run_revision: revision,
    expected_room_revision: revision,
    rubric_version: z.literal("content-quality-v1"),
    scores: contentWorkflowScores,
    notes: visibleText(2_000),
  })
  .strict();
// The notes rule as a check only: a stored note is returned as it was
// stored, so the returned evaluation keeps its hash and replays.
const storedEvaluationNotes = z.string().refine((value) => {
  const length = value.trim().length;
  return length >= 1 && length <= 2_000;
});
// A fresh evaluation's reviewer must name someone: an owner_id made only of
// blank-rendering fillers (Default_Ignorable / U+2800 / White_Space / Cc /
// U+FFF9-U+FFFB / U+13430-U+1343F, which trim() does not strip) identifies
// no reviewer. Stored evaluations pass the previous plain rule explicitly
// below, so a historically stored blank-rendering owner_id is still read back.
const visibleOwnerId = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      value
        .replace(
          /[\p{Default_Ignorable_Code_Point}\p{White_Space}\u2800\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu,
          "",
        )
        .trim().length > 0,
    { message: "Text must contain visible characters" },
  );
const contentWorkflowEvaluationBase = (
  notes: z.ZodType<string>,
  ownerId: z.ZodType<string> = visibleOwnerId,
  timestamp: z.ZodType<string> = isoDateTime,
  source: z.ZodType<ContentWorkflowSource> = contentWorkflowSource,
) =>
  z
  .object({
    evaluation_id: id,
    workflow_id: id,
    room_id: id,
    run_id: id,
    run_revision: revision,
    definition_hash: digest,
    rubric_version: z.literal("content-quality-v1"),
    scores: contentWorkflowScores,
    notes,
    result: z.enum(["manual_pass", "needs_revision"]),
    reviewer: z
      .object({
        kind: z.literal("owner"),
        owner_id: ownerId,
      })
      .strict(),
    evidence_class: z.literal("server_recorded_run_with_manual_review"),
    source,
    created_at: timestamp,
  })
  .strict()
  .superRefine((evaluation, issue) => {
    if (
      evaluation.run_id !== evaluation.source.run_id ||
      evaluation.run_revision !== evaluation.source.run_revision
    )
      issue.addIssue({
        code: "custom",
        message: "Evaluation run_id and run_revision must match source",
      });
  });
/** A new evaluation meets the current rubric rule: manual_pass needs every
 * dimension to score at least 3, and notes must contain visible text. */
export const contentWorkflowEvaluation =
  contentWorkflowEvaluationBase(visibleText(2_000)).superRefine((evaluation, issue) => {
    if (
      evaluation.result === "manual_pass" &&
      Object.values(evaluation.scores).some((score) => score < 3)
    )
      issue.addIssue({
        code: "custom",
        message: "manual_pass requires every dimension to score at least 3",
      });
  });
/** Reads an evaluation that is already stored. Evaluations saved before the
 * manual_pass rubric rule may carry a failing dimension; a new evaluation
 * must not. Stored evaluations are returned byte for byte. */
export const storedContentWorkflowEvaluation = contentWorkflowEvaluationBase(
  storedEvaluationNotes,
  z.string().trim().min(1).max(200),
  z.string(),
  storedContentWorkflowSource,
);
export type ContentWorkflowEvaluation = z.infer<
  typeof contentWorkflowEvaluation
>;

export const contentWorkflowInspectCommand = z
  .object({
    format: z.literal("api"),
    graph_json: z
      .string()
      .min(1)
      .max(CONTENT_WORKFLOW_LIMITS.graphBytes)
      .refine((value) => value.trim().length > 0, {
        message: "graph_json must not be empty",
      })
      .refine(
        (value) =>
          new TextEncoder().encode(value).length <=
          CONTENT_WORKFLOW_LIMITS.graphBytes,
        {
          message: "graph_json exceeds byte limit",
        },
      ),
  })
  .strict();
export const comfyGraphInspection = z
  .object({
    inspection_version: z.literal("comfy-inspection-v1"),
    format: z.literal("comfy-api"),
    structurally_valid: z.boolean(),
    execution_status: z.literal("not_admitted"),
    node_count: z
      .number()
      .int()
      .nonnegative()
      .max(CONTENT_WORKFLOW_LIMITS.graphNodes),
    link_count: z
      .number()
      .int()
      .nonnegative()
      .max(CONTENT_WORKFLOW_LIMITS.graphLinks),
    signature_snapshot: z.string().max(200).refine(hasVisibleText, "Text must contain visible characters"),
    classes: z
      .array(
        z
          .object({
            // Validation only, no trim: the stored class_type is the
            // inspector's own spelling, but a blank-rendering one
            // (annotation/Egyptian format included) names no class.
            class_type: z
              .string()
              .max(160)
              .refine(
                (value) => value.replace(/[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu, "").length > 0,
                "Text must contain visible characters",
              ),
            node_count: z.number().int().positive(),
            dependency_status: z.literal("unverified"),
            output_count: z.number().int().nonnegative().nullable(),
          })
          .strict(),
      )
      .max(CONTENT_WORKFLOW_LIMITS.graphNodes),
    issues: z
      .array(
        z
          .object({
            severity: z.enum(["error", "warning"]),
            code: visibleText(80),
            node_id: z.string().max(160).optional(),
            input: z.string().max(160).refine(hasVisibleText, "Text must contain visible characters").optional(),
            message: visibleText(500),
          })
          .strict(),
      )
      .max(CONTENT_WORKFLOW_LIMITS.graphIssues),
    limitations: z
      .array(visibleText(500))
      .min(1)
      .max(10)
      // Limitations are display text like tags, so uniqueness compares
      // the same rendering fold (workflowTagKey): an internal
      // whitespace run, a tab, a decomposed accent, an embedded
      // invisible format character, or a compatibility spelling must
      // not let the same limitation sit twice in the list.
      .refine(
        (items) =>
          new Set(items.map(workflowTagKey)).size === items.length,
        {
          message: "Duplicate limitation entry in comfyGraphInspection",
        },
      ),
  })
  .strict()
  .superRefine((inspection, ctx) => {
    if (
      inspection.structurally_valid &&
      inspection.issues.some((entry) => entry.severity === "error")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["structurally_valid"],
        message: "structurally_valid cannot be true when error issues are present",
      });
    }
    if (
      !inspection.structurally_valid &&
      !inspection.issues.some((entry) => entry.severity === "error")
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["structurally_valid"],
        message:
          "structurally_valid cannot be false without an error issue",
      });
    }
    const seenClasses = new Set<string>();
    // A class_type is a Comfy registry identifier, not a display label:
    // the inspector groups nodes by the exact class key it emits, so a
    // compatibility spelling (fullwidth letters, a circled digit) names
    // a different class and must stay round-trippable through this
    // validator — unlike workflow tags, it is not NFKC-folded. Only a
    // spelling carrying an invisible format character (annotation/
    // Egyptian format included) renders as the same class, so that
    // pre-existing fold stays.
    const classKey = (value: string): string =>
      value
        .normalize("NFC")
        .replace(/[\t\n\v\f\r\u0085]/gu, " ")
        .replace(
          /[\p{Default_Ignorable_Code_Point}\u2800\u0000-\u001f\u007f-\u009f\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu,
          "",
        )
        .replace(/\s+/gu, " ")
        .trim()
        .normalize("NFC");
    let classNodeTotal = 0;
    for (let i = 0; i < inspection.classes.length; i++) {
      const entry = inspection.classes[i]!;
      if (seenClasses.has(classKey(entry.class_type))) {
        ctx.addIssue({
          code: "custom",
          path: ["classes", i, "class_type"],
          message: "Duplicate class_type in inspection classes",
        });
      }
      seenClasses.add(classKey(entry.class_type));
      classNodeTotal += entry.node_count;
    }
    if (classNodeTotal > inspection.node_count) {
      ctx.addIssue({
        code: "custom",
        path: ["classes"],
        message: "Sum of class node counts cannot exceed node_count",
      });
    }
    // The inspector only counts a link while walking the inputs of a
    // node that passed validation, and every such node is accounted in
    // classes. A report whose classes account for no node (an empty
    // graph, or one whose nodes were all invalid) therefore cannot
    // carry links, however many invalid nodes node_count names.
    if (inspection.link_count > 0 && classNodeTotal === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["link_count"],
        message: "link_count requires at least one valid node in classes",
      });
    }
    // Invalid nodes are counted in node_count but omitted from classes,
    // so a shortfall is legitimate only alongside the error that caused
    // it. A structurally valid report has no invalid nodes: its classes
    // must account for every node, and the graph it inspected was
    // non-empty (the inspector refuses an empty graph as an error).
    if (
      inspection.structurally_valid &&
      (inspection.node_count < 1 || classNodeTotal !== inspection.node_count)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["classes"],
        message:
          "Structurally valid inspection classes must account for every node",
      });
    }
  });
export type ComfyGraphInspection = z.infer<typeof comfyGraphInspection>;

export const contentWorkflowCatalog = z
  .object({
    catalog_version: z.literal("content-workflows-v1"),
    // The shipped catalog carries an ISO date; fixtures also use a full
    // ISO datetime. Anything else (blank, free text, an impossible
    // calendar date) is not a freshness stamp a reader can trust.
    checked_at: z.union([z.iso.date(), z.iso.datetime()]),
    native_presets: z.array(visibleText(80)).max(6),
    providers: z
      .array(
        z
          .object({
            id: visibleText(80),
            name: visibleText(100),
            delivery: z.enum(["open_source", "hosted", "hybrid", "utility"]),
            status: z.enum([
              "learning_only",
              "inspect_only",
              "creator_capability_required",
            ]),
            summary: visibleText(1_000),
            sources: z
              .array(
                z
                  .object({
                    label: visibleText(100),
                    url: z
                      .url({ protocol: /^https$/ })
                      .max(500)
                      .refine(
                        (value) => {
                          if (!URL.canParse(value)) return false;
                          if (!/^https:\/\//i.test(value)) return false;
                          if (/^https:[\\/]*[^\\/?#]*@/i.test(value))
                            return false;
                          const parsed = new URL(value);
                          const host = parsed.hostname
                            .toLowerCase()
                            .replace(/\.$/, "");
                          const privateSuffix = [
                            "localhost",
                            "local",
                            "internal",
                            "lan",
                            "home",
                            "corp",
                            "intranet",
                            "arpa",
                            "test",
                            "invalid",
                            "example",
                            "onion",
                            "alt",
                          ].some(
                            (suffix) =>
                              host === suffix || host.endsWith(`.${suffix}`),
                          );
                          return (
                            parsed.protocol === "https:" &&
                            parsed.username === "" &&
                            parsed.password === "" &&
                            host.includes(".") &&
                            !host.includes(":") &&
                            !/^\d+\.\d+\.\d+\.\d+$/.test(host) &&
                            !privateSuffix
                          );
                        },
                        {
                          message:
                            "Source URL must be an HTTPS URL without credentials",
                        },
                      ),
                  })
                  .strict(),
              )
              .min(1)
              .max(5)
              .refine(
                (sources) => {
                  const canonical = (url: string) => {
                    try {
                      const parsed = new URL(url);
                      // A fragment names a place inside the source, not
                      // a different source, and a trailing dot is the
                      // same host spelled as an absolute DNS name.
                      parsed.hash = "";
                      if (parsed.hostname.endsWith(".")) {
                        parsed.hostname = parsed.hostname.slice(0, -1);
                      }
                      // Percent-encoding an unreserved character
                      // (RFC 3986) names the same URL as the character
                      // itself; other escapes keep an uppercase hex
                      // spelling so %2f and %2F also agree.
                      return parsed.href.replace(
                        /%([0-9A-Fa-f]{2})/g,
                        (_escape, hex: string) => {
                          const char = String.fromCharCode(
                            parseInt(hex, 16),
                          );
                          return /[A-Za-z0-9\-._~]/.test(char)
                            ? char
                            : `%${hex.toUpperCase()}`;
                        },
                      );
                    } catch {
                      return url;
                    }
                  };
                  return (
                    new Set(sources.map((source) => canonical(source.url)))
                      .size === sources.length
                  );
                },
                { message: "Duplicate source URL in provider sources" },
              ),
          })
          .strict(),
      )
      .max(25),
    modules: z
      .array(
        z
          .object({
            id: visibleText(40),
            title: visibleText(100),
            deliverable: visibleText(1_000),
            acceptance: visibleText(1_000),
            status: z.literal("not_evaluated"),
          })
          .strict(),
      )
      .max(12),
  })
  .strict()
  .superRefine((catalog, issue) => {
    // Catalogue ids and presets are authored entries in the shipped
    // catalog (native_presets are copied from CREATOR_PRESETS; no
    // producer emits arbitrary provider/module ids for a consumer to
    // round-trip, unlike Comfy class types above), so two spellings
    // that render as one (composed/decomposed Unicode, a compatibility
    // spelling such as fullwidth letters or a circled digit — hence
    // NFKC — a whitespace run, an embedded invisible format character)
    // are one entry, not two.
    const catalogueKey = (value: string): string =>
      value
        // Same narrowing as workflowTagKey above: a mixed number or a
        // script position is a different catalogue entry, not a
        // respelling of the plain quantity.
        .replace(/[\ue000-\ue002]/gu, "")
        .replace(/[\ufeff\u034f]/gu, "")
        .replace(/([\p{Nd}\u24ea\u2460-\u2473\u3251-\u325f\u32b1-\u32bf\u00b9\u00b2\u00b3\u2070\u2074-\u2079\u2080-\u2089](?:\ufe0e|\ufe0f)?\u20e3?)(?=[\u00bc-\u00be\u2150-\u215e\u2189])/gu, "$1\ue000")
        .replace(/[\u00b9\u00b2\u00b3\u02b0-\u02b8\u02e0-\u02e4\u1d2c-\u1d61\u1d9b-\u1dbf\u2070\u2071\u2074-\u207f]/gu, "\ue001$&")
        .replace(/[\u1d62-\u1d6a\u2080-\u208e\u2090-\u209c]/gu, "\ue002$&")
        .normalize("NFKC")
        .replace(/[\t\n\v\f\r\u0085]/gu, " ")
        .replace(
          /[\p{Default_Ignorable_Code_Point}\u2800\u0000-\u001f\u007f-\u009f\uFFF9-\uFFFB\u{13430}-\u{1343F}\u20E3]/gu,
          "",
        )
        .replace(/\s+/gu, " ")
        .trim()
        .normalize("NFKC")
        .replace(/[\u2044\u2215]/gu, "/");
    if (
      new Set(catalog.native_presets.map(catalogueKey)).size !==
      catalog.native_presets.length
    )
      issue.addIssue({
        code: "custom",
        path: ["native_presets"],
        message: "Duplicate native_presets entry",
      });
    if (
      new Set(catalog.providers.map((provider) => catalogueKey(provider.id))).size !==
      catalog.providers.length
    )
      issue.addIssue({
        code: "custom",
        path: ["providers"],
        message: "Duplicate provider id",
      });
    if (
      new Set(catalog.modules.map((module) => catalogueKey(module.id))).size !==
      catalog.modules.length
    )
      issue.addIssue({
        code: "custom",
        path: ["modules"],
        message: "Duplicate module id",
      });
    // Authored display names share the existing quantity-preserving fold.
    // Space-width fillers separate words; stored spellings remain untouched.
    const labelKey = (value: string) => catalogueKey(
      value.replace(/[\u2800\u115f\u1160\u3164\uffa0]/gu, " "),
    );
    if (new Set(catalog.providers.map((item) => labelKey(item.name))).size !== catalog.providers.length)
      issue.addIssue({ code: "custom", path: ["providers"], message: "Duplicate provider name" });
    if (new Set(catalog.modules.map((item) => labelKey(item.title))).size !== catalog.modules.length)
      issue.addIssue({ code: "custom", path: ["modules"], message: "Duplicate module title" });
    catalog.providers.forEach((provider, index) => {
      if (new Set(provider.sources.map((item) => labelKey(item.label))).size !== provider.sources.length)
        issue.addIssue({ code: "custom", path: ["providers", index, "sources"], message: "Duplicate source label in provider sources" });
    });
  });
export type ContentWorkflowCatalog = z.infer<typeof contentWorkflowCatalog>;
