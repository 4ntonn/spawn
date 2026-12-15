import { describe, expect, it } from "vitest";
import {
  allowedRoles,
  coordinatorPlanJsonSchema,
  coordinatorPlanOutput,
  coordinatorPlanningContract,
  coordinatorPlanningPrompt,
  coordinatorStructuredOutput,
  coordinatorWorkDecisionContract,
  coordinatorWorkDecisionJsonSchema,
  coordinatorWorkDecisionOutput,
  coordinatorWorkDecisionPrompt,
} from "../src/core/coordinator-contract";
import {
  roomRoutingCapability,
  workDecisionCapabilities,
} from "../src/core/native-work-requirement";

// Self-contained: how SPAWN's room coordinator plans work. No storage, routing
// or spending. Published with SPAWN's open agent code.
const research = () => coordinatorPlanningContract("research", "1000", "100");
const plan = {
  summary: "Find cited facts, then synthesize.",
  specialists: [
    { key: "r", name: "Researcher", instructions: "Extract cited facts from S1.", role: "researcher" },
    { key: "s", name: "Synthesizer", instructions: "Write the brief from reviewed findings.", role: "synthesizer" },
  ],
  steps: [
    { step_id: "find", brief: "Cite S1 facts.", specialist_key: "r", depends_on: [] },
    { step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: ["find"] },
  ],
};

describe("allowed roles", () => {
  it("cannot be rewritten through the returned array", () => {
    const roles = allowedRoles("research");
    expect(roles).toEqual(["researcher", "synthesizer"]);
    expect(() => (roles as string[]).push("builder")).toThrow();
    expect(allowedRoles("research")).toEqual(["researcher", "synthesizer"]);
  });
});

describe("plan budget", () => {
  it("allows one planning call plus one execution and one review per step", () => {
    // (1000 - 100) / (2 * 100) = 4 affordable steps, capped at the platform maximum.
    expect(research().max_steps).toBeLessThanOrEqual(4);
    expect(research().max_steps).toBeGreaterThanOrEqual(1);
    expect(coordinatorPlanningContract("research", "500", "100").max_steps).toBe(2);
  });
  it("refuses a budget too small for one step, and trading rooms", () => {
    expect(() => coordinatorPlanningContract("research", "299", "100")).toThrow();
    expect(() => coordinatorPlanningContract("trading", "1000", "100")).toThrow();
  });
});

describe("plan output", () => {
  it("accepts a valid plan and limits roles to the room kind", () => {
    expect(coordinatorPlanOutput(JSON.stringify(plan), research())).toEqual(plan);
    const schema = coordinatorPlanJsonSchema(research()) as unknown as { properties: { specialists: { items: { properties: { role: { enum: string[] } } } } } };
    expect(schema.properties.specialists.items.properties.role.enum).toEqual(["researcher", "synthesizer"]);
  });
  it.each([
    ["a role from another room kind", { ...plan, specialists: [{ ...plan.specialists[0], role: "builder" }, plan.specialists[1]] }],
    ["more steps than the budget allows", { ...plan, steps: Array.from({ length: 9 }, (_, i) => ({ step_id: "s" + i, brief: "b", specialist_key: "r", depends_on: [] })) }],
    ["an extra field", { ...plan, note: "x" }],
  ])("rejects %s", (_name, value) => {
    expect(() => coordinatorPlanOutput(JSON.stringify(value), research())).toThrow();
  });
  it("constrains depends_on entries to the step-id pattern in the advertised schema", () => {
    type StepProps = { step_id: { pattern: string }; depends_on: { items: { pattern?: string } } };
    const planSteps = (coordinatorPlanJsonSchema(research()) as unknown as {
      properties: { steps: { items: { properties: StepProps } } };
    }).properties.steps.items.properties;
    expect(planSteps.depends_on.items.pattern).toBe(planSteps.step_id.pattern);
    const decisionSteps = (coordinatorWorkDecisionJsonSchema(
      coordinatorWorkDecisionContract("research", "1000", "100"),
    ) as unknown as {
      properties: { plan: { anyOf: [{ properties: { steps: { items: { properties: StepProps } } } }] } };
    }).properties.plan.anyOf[0].properties.steps.items.properties;
    expect(decisionSteps.depends_on.items.pattern).toBe(decisionSteps.step_id.pattern);
  });
  it("accepts a step brief that cites a real lower-case hostname", () => {
    const cited = { ...plan, steps: [{ ...plan.steps[0], brief: "Cite S1 (https://asianamericanstudies.cornell.edu/about-us)." }, plan.steps[1]] };
    expect(coordinatorPlanOutput(JSON.stringify(cited), research())).toEqual(cited);
  });
  it("rejects text that is not one JSON object", () => {
    expect(() => coordinatorPlanOutput("Here is the plan: {}", research())).toThrow();
  });
    it("rejects blank-rendering-only plan text and keeps visible text", () => {
          const blank = "\u2800";
          expect(() => coordinatorPlanOutput(JSON.stringify({ ...plan, summary: blank }), research())).toThrow();
          expect(() =>
                  coordinatorPlanOutput(
                            JSON.stringify({ ...plan, specialists: [{ ...plan.specialists[0], name: blank }, plan.specialists[1]] }),
                            research(),
                          ),
                     ).toThrow();
          expect(() =>
                  coordinatorPlanOutput(
                            JSON.stringify({ ...plan, specialists: [{ ...plan.specialists[0], instructions: blank }, plan.specialists[1]] }),
                            research(),
                          ),
                     ).toThrow();
          expect(() =>
                  coordinatorPlanOutput(
                            JSON.stringify({ ...plan, steps: [{ ...plan.steps[0], brief: blank }, plan.steps[1]] }),
                            research(),
                          ),
                     ).toThrow();
          const visible = { ...plan, summary: "Launch \u2800flow" };
          expect(coordinatorPlanOutput(JSON.stringify(visible), research())).toEqual(visible);
    });
});

describe("work decision", () => {
  const contract = () => coordinatorWorkDecisionContract("research", "1000", "100");
  it("accepts a local plan, or an honest stop with plan null", () => {
    const assessment = { required_capabilities: ["research.cited_findings"], unmet_requirements: [], requires_additional_authority: false, rationale: "Supplied sources suffice." };
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan }), contract()).plan).toEqual(plan);
    const stop = { ...assessment, unmet_requirements: ["Needs web browsing"], requires_additional_authority: true };
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment: stop, plan: null }), contract()).plan).toBeNull();
  });
  it("rejects a plan beside a foreign-capability assessment", () => {
    const assessment = { required_capabilities: ["art.image_generate"], unmet_requirements: [], requires_additional_authority: false, rationale: "Needs an image." };
    expect(() =>
      coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan }), contract()),
    ).toThrow(/COORDINATOR_WORK_DECISION_INVALID/);
    const mixed = { ...assessment, required_capabilities: ["research.cited_findings", "video.render"] };
    expect(() =>
      coordinatorWorkDecisionOutput(JSON.stringify({ assessment: mixed, plan }), contract()),
    ).toThrow(/COORDINATOR_WORK_DECISION_INVALID/);
  // The same foreign-capability assessment with plan null still parses
  // (honest stop), and a repeated local capability beside a plan parses.
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan: null }), contract()).plan).toBeNull();
    const repeated = { ...assessment, required_capabilities: ["research.cited_findings", "research.cited_findings"] };
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment: repeated, plan }), contract()).plan).toEqual(plan);
  });
  it("accepts a repeated capability, because the strict response schema never asks for unique items", () => {
    // response_format is {type:"array", maxItems:4, items:{enum}} with no
    // uniqueItems, and the prompt says nothing about uniqueness. A repeated
    // entry therefore satisfies the contract the model was given; rejecting it
    // spends the call and returns COORDINATOR_WORK_DECISION_INVALID.
    const assessment = { required_capabilities: ["coding.diff_review", "coding.diff_review"], unmet_requirements: [], requires_additional_authority: false, rationale: "A local diff review suffices." };
    const decision = () => coordinatorWorkDecisionContract("coding", "1000", "100");
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan: null }), decision()).assessment).toEqual(assessment);
    expect(coordinatorStructuredOutput(JSON.stringify({ assessment, plan: null }), decision())).toEqual({ assessment, plan: null });
  });
  it("cannot rewrite the advertised work-decision capabilities in place", () => {
    expect(Object.isFrozen(workDecisionCapabilities)).toBe(true);
    expect(() => {
      (workDecisionCapabilities as unknown as string[]).push("art.pixel_grid");
    }).toThrow();
    expect([...workDecisionCapabilities]).toEqual([
      "research.cited_findings",
      "coding.diff_review",
      "art.image_generate",
      "video.render",
    ]);
  });
  it("offers the model exactly the capabilities the validator accepts", () => {
    const decision = () => coordinatorWorkDecisionContract("coding", "1000", "100");
    const advertised = coordinatorWorkDecisionJsonSchema(decision()).properties.assessment.properties.required_capabilities as {
      items: { enum: readonly string[] }; uniqueItems?: boolean;
    };
    const prompt = coordinatorWorkDecisionPrompt("Fix the bug in S1.", "coding", "1000", "100");
    expect(advertised.items.enum).toEqual([...workDecisionCapabilities]);
    expect(advertised.uniqueItems).toBeUndefined();
    for (const capability of workDecisionCapabilities) expect(prompt).toContain(capability);
    const accepts = (capability: string) => {
      const assessment = { required_capabilities: [capability], unmet_requirements: [], requires_additional_authority: false, rationale: "Local work suffices." };
      return (coordinatorStructuredOutput(JSON.stringify({ assessment, plan: null }), decision()) as {
        assessment: { required_capabilities: string[] };
      }).assessment.required_capabilities;
    };
    for (const capability of roomRoutingCapability.options) {
      if ((workDecisionCapabilities as readonly string[]).includes(capability)) expect(accepts(capability)).toEqual([capability]);
      // A routing capability the decision never offers (art.pixel_grid) is not a valid answer.
      else expect(() => accepts(capability)).toThrow(/COORDINATOR_WORK_DECISION_INVALID/);
    }
  });
});

describe("review output", () => {
  const candidate = "sha256:" + "a".repeat(64);
  it("binds the review to the exact candidate", () => {
    const review = { decision: "approve", candidate_hash: candidate, evidence: "Every claim cites S1." };
    expect(coordinatorStructuredOutput(JSON.stringify(review), { kind: "coordinator_review_json_v1", candidate_hash: candidate })).toEqual(review);
    expect(() => coordinatorStructuredOutput(JSON.stringify({ ...review, candidate_hash: "sha256:" + "b".repeat(64) }),
      { kind: "coordinator_review_json_v1", candidate_hash: candidate })).toThrow();
  });
    it("rejects blank-rendering-only review evidence", () => {
          const review = { decision: "approve", candidate_hash: candidate, evidence: "\u2800" };
          expect(() =>
                  coordinatorStructuredOutput(JSON.stringify(review), { kind: "coordinator_review_json_v1", candidate_hash: candidate }),
                     ).toThrow();
    });
});

describe("prompts", () => {
  it("state the budget, the room's roles and the source rules, and embed the goal as data", () => {
    const prompt = coordinatorPlanningPrompt("Summarize S1.", "research", "1000", "100", research());
    expect(prompt).toContain("execution step");
    expect(prompt).toContain("researcher and one synthesizer");
    expect(prompt).toContain("never claim browsing");
    expect(prompt.trim().split("\n").at(-1)).toContain('"goal":"Summarize S1."');
    const decision = coordinatorWorkDecisionPrompt("Fix the bug in S1.", "coding", "1000", "100");
    expect(decision).toContain("coding.diff_review");
    expect(decision).toContain("Do not claim tests ran.");
  });
  it("refuse an empty goal", () => {
    expect(() => coordinatorPlanningPrompt(" ", "research", "1000", "100")).toThrow();
  });
});

describe("plan structural references", () => {
  // Both prompts state the same hard structural rules ("Use unique specialist
  // keys and step IDs. Every specialist must be used. Dependencies must
  // reference step IDs and form an acyclic graph."), and coordinatorPlanOutput
  // claims to "validate the entire original plan before a lossless internal
  // action projection". But the approval gate never resolves a reference: a
  // plan whose synthesis depends on a step that does not exist, whose steps
  // form a cycle, whose step names a specialist that does not exist, or whose
  // IDs are duplicated is accepted, and no later step can project it.
  // Budget 700/100 affords 3 steps, so none of these is a budget rejection.
  const threeStep = () => coordinatorPlanningContract("research", "700", "100");
  const validThreeStep = {
    summary: "Find cited facts, then synthesize.",
    specialists: [
      { key: "r", name: "Researcher", instructions: "Extract cited facts from S1 and S2.", role: "researcher" },
      { key: "s", name: "Synthesizer", instructions: "Write the brief from reviewed findings.", role: "synthesizer" },
    ],
    steps: [
      { step_id: "find", brief: "Cite S1 facts.", specialist_key: "r", depends_on: [] },
      { step_id: "find2", brief: "Cite S2 facts.", specialist_key: "r", depends_on: ["find"] },
      { step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: ["find", "find2"] },
    ],
  };
  it("admits a 3-step budget and accepts the well-formed three-step plan", () => {
    expect(threeStep().max_steps).toBe(3);
    expect(coordinatorPlanOutput(JSON.stringify(validThreeStep), threeStep())).toEqual(validThreeStep);
  });
  it("rejects a dependency on a step ID that does not exist", () => {
    const dangling = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, depends_on: ["find", "ghost"] } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(dangling), threeStep())).toThrow();
  });
  it("rejects a dependency cycle", () => {
    const cyclic = {
      ...validThreeStep,
      steps: [
        { step_id: "find", brief: "Cite S1 facts.", specialist_key: "r", depends_on: ["write"] },
        { step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: ["find"] },
      ],
    };
    expect(() => coordinatorPlanOutput(JSON.stringify(cyclic), threeStep())).toThrow();
  });
  it("rejects a step routed to a specialist key that does not exist", () => {
    const ghost = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "find2" ? { ...step, specialist_key: "ghost" } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(ghost), threeStep())).toThrow();
  });
  it("rejects duplicate step IDs", () => {
    const dupSteps = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "find2" ? { ...step, step_id: "find" } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(dupSteps), threeStep())).toThrow();
  });
  it("rejects duplicate specialist keys", () => {
    const dupKeys = { ...validThreeStep, specialists: validThreeStep.specialists.map((entry) => entry.key === "s" ? { ...entry, key: "r" } : entry) };
    expect(() => coordinatorPlanOutput(JSON.stringify(dupKeys), threeStep())).toThrow();
  });
  it("rejects reserved planning and review_ step IDs", () => {
    const planningId = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "find" ? { ...step, step_id: "planning" } : { ...step, depends_on: step.depends_on.map((dep) => dep === "find" ? "planning" : dep) }) };
    const reviewId = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, step_id: "review_1" } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(planningId), threeStep())).toThrow();
    expect(() => coordinatorPlanOutput(JSON.stringify(reviewId), threeStep())).toThrow();
  });
  it("rejects unused specialists", () => {
    const unused = { ...validThreeStep, steps: validThreeStep.steps.map((step) => ({ ...step, specialist_key: "r" })) };
    expect(() => coordinatorPlanOutput(JSON.stringify(unused), threeStep())).toThrow();
  });
  it("rejects duplicate depends_on entries", () => {
    const dupDeps = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, depends_on: ["find", "find"] } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(dupDeps), threeStep())).toThrow();
  });
  it("rejects a synthesis that does not directly depend on every research step", () => {
    const subset = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, depends_on: ["find2"] } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(subset), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
    const detached = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, depends_on: [] } : step) };
    expect(() => coordinatorPlanOutput(JSON.stringify(detached), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
    const twice = { ...validThreeStep, steps: [validThreeStep.steps[0], validThreeStep.steps[2], { step_id: "write2", brief: "Synthesize again.", specialist_key: "s", depends_on: ["find"] }] };
    expect(() => coordinatorPlanOutput(JSON.stringify(twice), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
    const noResearch = { summary: "Synthesize without research.", specialists: [validThreeStep.specialists[1]], steps: [{ step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: [] }] };
    expect(() => coordinatorPlanOutput(JSON.stringify(noResearch), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
  });
  it("rejects a research plan with no synthesis step at a multi-step budget", () => {
    // The prompts fund one researcher plus one synthesizer whenever the
    // budget affords the pair, so a researcher-only plan at max_steps >= 2
    // executes without ever producing the cited synthesis. Only the
    // one-step budget admits a lone researcher (it does both jobs).
    const noSynthesis = { ...validThreeStep, specialists: [validThreeStep.specialists[0]], steps: validThreeStep.steps.filter((step) => step.step_id !== "write") };
    expect(() => coordinatorPlanOutput(JSON.stringify(noSynthesis), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
    const loneResearcher = { ...noSynthesis, steps: [validThreeStep.steps[0]] };
    expect(() => coordinatorPlanOutput(JSON.stringify(loneResearcher), threeStep())).toThrow(/INVALID_MODEL_OUTPUT/);
  });
  it("rejects the same malformed plan through the work-decision path", () => {
    const contract = coordinatorWorkDecisionContract("research", "700", "100");
    const assessment = { required_capabilities: ["research.cited_findings"], unmet_requirements: [], requires_additional_authority: false, rationale: "Supplied sources suffice." };
    const noSynthesis = { ...validThreeStep, specialists: [validThreeStep.specialists[0]], steps: validThreeStep.steps.filter((step) => step.step_id !== "write") };
    expect(() => coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan: noSynthesis }), contract)).toThrow();
    const dangling = { ...validThreeStep, steps: validThreeStep.steps.map((step) => step.step_id === "write" ? { ...step, depends_on: ["find", "ghost"] } : step) };
    expect(() => coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan: dangling }), contract)).toThrow();
    expect(coordinatorWorkDecisionOutput(JSON.stringify({ assessment, plan: validThreeStep }), contract).plan).toEqual(validThreeStep);
  });
});

describe("one-step research budget", () => {
  // A parent cap of 300 with a per-call cap of 100 admits the request with
  // max_steps 1, but the research prompts used to demand two specialists and
  // two execution steps. No plan could satisfy both: the two-step plan the
  // instruction describes is rejected by coordinatorPlanOutput.
  const oneStep = () => coordinatorPlanningContract("research", "300", "100");
  const oneStepPlan = {
    summary: "Research S1 and synthesize the findings in one step.",
    specialists: [
      { key: "r", name: "Researcher", instructions: "Extract cited facts from S1 and synthesize them.", role: "researcher" },
    ],
    steps: [
      { step_id: "find", brief: "Cite S1 facts and synthesize.", specialist_key: "r", depends_on: [] },
    ],
  };
  it("admits a 3x budget with one execution step, and 5x with two", () => {
    expect(oneStep().max_steps).toBe(1);
    expect(coordinatorPlanningContract("research", "499", "100").max_steps).toBe(1);
    expect(coordinatorPlanningContract("research", "500", "100").max_steps).toBe(2);
  });
  it("gives the one-step research room a satisfiable planning instruction", () => {
    const prompt = coordinatorPlanningPrompt("Summarize S1.", "research", "300", "100", oneStep(), undefined, undefined, "v2");
    expect(prompt).toContain("at most 1 execution step");
    expect(prompt).not.toContain("one researcher and one synthesizer");
    expect(prompt).not.toContain("one research step plus exactly one final synthesis");
    expect(prompt).toContain("one researcher only");
    const twoStep = coordinatorPlanningPrompt("Summarize S1.", "research", "500", "100");
    expect(twoStep).toContain("at most 2 execution step");
    expect(twoStep).toContain("one research step plus exactly one final synthesis");
  });
  it("accepts the one-step plan the instruction describes", () => {
    expect(coordinatorPlanOutput(JSON.stringify(oneStepPlan), oneStep())).toEqual(oneStepPlan);
  });
  it("gives the one-step research room a satisfiable work-decision instruction", () => {
    const decision = coordinatorWorkDecisionPrompt("Summarize S1.", "research", "300", "100", "v2");
    expect(decision).toContain("at most 1 execution step");
    expect(decision).not.toContain("one researcher plus one synthesizer");
    expect(decision).toContain("one researcher only");
  });
});

describe("coordinator prompt versions", () => {
  // v1 is the legacy wording quotes pin: retained work must replay with
  // byte-identical prompt text, so v1 keeps the pre-PR two-step wording for
  // every budget, including one-step. v2 carries the one-step instruction.
  const oneStep = () => coordinatorPlanningContract("research", "300", "100");
  const legacyDecision = "Use one researcher plus one synthesizer. Exactly one final synthesis must directly depend on every research step. Cite supplied source IDs, flag unavailable evidence, never invent browsing or citations.";
  const legacyPlanTwoStep = "Use one researcher and one synthesizer. Only supplied sources; cite them, flag missing evidence, never claim browsing. Use one research step plus exactly one final synthesis, with dependencies research:[], synthesis:[research].";
  it("keeps v1 byte-identical to the legacy wording for one-step and two-step budgets", () => {
    const decision = coordinatorWorkDecisionPrompt("Summarize S1.", "research", "300", "100");
    expect(decision).toContain(legacyDecision);
    expect(decision).not.toContain("one researcher only");
    expect(coordinatorWorkDecisionPrompt("Summarize S1.", "research", "300", "100", "v1")).toBe(decision);
    const plan = coordinatorPlanningPrompt("Summarize S1.", "research", "300", "100", oneStep());
    expect(plan).toContain(legacyPlanTwoStep);
    expect(plan).not.toContain("one researcher only");
    expect(coordinatorPlanningPrompt("Summarize S1.", "research", "300", "100", oneStep(), undefined, undefined, "v1")).toBe(plan);
    const twoStepPlan = coordinatorPlanningPrompt("Summarize S1.", "research", "500", "100");
    expect(twoStepPlan).toContain(legacyPlanTwoStep);
    expect(twoStepPlan).not.toContain("one researcher only");
  });
  it("gives v2 the one-step instruction at one step and keeps two steps at two", () => {
    const oneStepDecision = coordinatorWorkDecisionPrompt("Summarize S1.", "research", "300", "100", "v2");
    expect(oneStepDecision).toContain("one researcher only");
    expect(oneStepDecision).not.toContain("one researcher plus one synthesizer");
    const twoStepDecision = coordinatorWorkDecisionPrompt("Summarize S1.", "research", "500", "100", "v2");
    expect(twoStepDecision).toContain("one researcher plus one synthesizer");
    expect(twoStepDecision).not.toContain("one researcher only");
    const oneStepPlan = coordinatorPlanningPrompt("Summarize S1.", "research", "300", "100", oneStep(), undefined, undefined, "v2");
    expect(oneStepPlan).toContain("one researcher only");
    expect(oneStepPlan).not.toContain("one researcher and one synthesizer");
    const twoStepPlan = coordinatorPlanningPrompt("Summarize S1.", "research", "500", "100", undefined, undefined, undefined, "v2");
    expect(twoStepPlan).toContain("one research step plus exactly one final synthesis");
    expect(twoStepPlan).not.toContain("one researcher only");
  });
});

describe("work decision diagnostics", () => {
  const decisionContract = () => coordinatorWorkDecisionContract("research", "1000", "100");
  it("forwards parse, schema, and nested plan diagnostics through coordinatorStructuredOutput", () => {
    const parseUpdates: unknown[] = [];
    expect(() =>
      coordinatorStructuredOutput("{not json", decisionContract(), (u) => parseUpdates.push(u)),
    ).toThrow();
    expect(parseUpdates.length).toBeGreaterThan(0);

    const schemaUpdates: Array<Record<string, unknown>> = [];
    expect(() =>
      coordinatorStructuredOutput(
        JSON.stringify({ decision: "unknown_decision", plan: null }),
        decisionContract(),
        (u) => schemaUpdates.push(u as Record<string, unknown>),
      ),
    ).toThrow(/COORDINATOR_WORK_DECISION_INVALID/);
    expect(schemaUpdates).toContainEqual(
      expect.objectContaining({
        structured_output_rejection: "schema",
        action_schema_issues: expect.any(Array),
      }),
    );

    const nestedPlanUpdates: Array<Record<string, unknown>> = [];
    const assessment = {
      required_capabilities: ["research.cited_findings"],
      unmet_requirements: [],
      requires_additional_authority: false,
      rationale: "Supplied sources suffice.",
    };
    expect(() =>
      coordinatorStructuredOutput(
        JSON.stringify({
          assessment,
          plan: {
            ...plan,
            steps: [
              { step_id: "planning", brief: "Reserved id.", specialist_key: "r", depends_on: [] },
              { step_id: "write", brief: "Synthesize.", specialist_key: "s", depends_on: ["planning"] },
            ],
          },
        }),
        decisionContract(),
        (u) => nestedPlanUpdates.push(u as Record<string, unknown>),
      ),
    ).toThrow(/INVALID_MODEL_OUTPUT/);
    expect(nestedPlanUpdates).toContainEqual(
      expect.objectContaining({ structured_output_rejection: "contract" }),
    );
  });
});
