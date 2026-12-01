# Definition transfer boundary

Refs #47 #56. Extract the narrow reusable source selection and retained-definition decoder from the existing native helper boundaries (source capture blob 2b574e8849cc7be04881a5bddd1cd9780971b478; materialization helper blob 27202ae1f65033c880e74d4cf5e7e47baad030f8). No native implementation or operator data is included.

Use the existing ContentWorkflowRecords library and creatorDefinition parser. The native authenticated host must establish a completed immutable source run, same-owner room scope, manual evaluation, acceptance, release rights and exact source/recipient authority. The public helper transfers the canonical selected definition only. Reject references to donor-local resident, media, recipe, preset or source IDs; never silently rewrite a reviewed definition. Verify exact bytes, not normalized substitute bytes. The agent definition version accepts only name, system instructions and backstory. The host must also enforce substantive disclosure/secret policy, not rely on a string scanner as proof of no credentials. Do not publish an entire library entry or source run.

After receiving acceptance the existing native materialization/adoption path creates held/disabled definitions and later a fresh draft. Task admission, local role binding, reviewed current budget and provider qualification are separate. Historical evaluations do not qualify a model or confer a grant. Corrections and revocations must be resolved in the native lineage/use boundary; this decoder does not own that state.

Run from protocol:

    node --experimental-strip-types --test spawn-backend/tests/knowledge-definition-transfer.node.test.mjs

Actual Node 22.16.0 5/5 and isolated strict TypeScript 5.8.3 passed with the synthetic host/codec. The synthetic parser is an identity copy, not full schema validation; run the qualified checkout with the actual creatorDefinition parser and native adapters before claiming integration. The completed-run/evaluation/provider/output evidence and optional private acceptance linkage of #56 remain canonical library work, not proven by this helper. Source provenance/export mapping, actual author sign-off and independent review pending.
