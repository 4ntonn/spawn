// A host port may return one live, mutable snapshot from every readOriginal
// call (the native qualification's restart port does: readOriginal:async()=>original).
// #verify re-reads the original after the checkout, recovery and stage awaits
// and compares it with the first read. That comparison must see the first
// read's values, not the same object, or a changed original is attached.
import { createHash } from "node:crypto";
import { expect, test } from "vitest";
// @ts-ignore
import { NativeDeltaW6Attribution } from "../../verification/execution/delta/native-attribution.mjs";
// @ts-ignore
import { canonicalJson } from "../src/core/research-exchange.mjs";
// @ts-ignore
import { DELTA_RISC_ZERO_PROFILE } from "../../verification/execution/verify.mjs";

const sha = (b: string | Uint8Array) => "sha256:" + createHash("sha256").update(b).digest("hex");
const digest = (v: unknown) => sha(canonicalJson(v));

function harness(mutateDuringCheckout: (original: any) => void) {
  const actor = { controlling_principal: "p", installation_id: "i", grant_epoch: 1 };
  const plan: any = {
    mission_id: "m", mission_revision: 1, work_id: "w", work_revision: 1, owner_id: "o", project_id: "pr",
    room_id: "r", room_revision: 1, mandate_sha256: sha("a"), baseline_sha256: sha("b"), mission_sha256: sha("c"),
    work_sha256: sha("d"), source_binding_sha256: sha("e"), target_sha256: sha("f"), knowledge_release_sha256: sha("g"),
    actors: { formalization: actor },
    checker: { policy_sha256: sha("h"), statement_sha256: sha("i"), imports_sha256: sha("j"), axiom_policy_sha256: sha("k"),
      claim_strength: "x", repository: "repo", repository_id: "rid", base: "0".repeat(40) },
    cancelled: false, baseline_complete: true,
  };
  const { cancelled, baseline_complete, ...immutable } = plan;
  const request: any = { version: "spawn.slop-cash.mission-v2", stage: "formalization", actor,
    plan_sha256: digest(immutable) };
  for (const k of ["mission_id","mission_revision","work_id","work_revision","owner_id","project_id","room_id","room_revision",
    "mandate_sha256","baseline_sha256","mission_sha256","work_sha256","source_binding_sha256","target_sha256","knowledge_release_sha256"])
    request[k] = plan[k];
  const key = { version: request.version, owner_id: "o", project_id: "pr", mission_id: "m", mission_revision: 1,
    work_id: "w", work_revision: 1, stage: "formalization" };
  request.original_key = "delta-v2-" + digest(key).slice(7);
  // A host that returns its live (mutable) original object on every read.
  const original: any = { state: "selected", original_key: request.original_key, request_sha256: digest(request),
    native_id: "native-A", selection: { outcome: "result", candidate: { source_receipt_sha256: sha("src") },
      release_sha256: sha("rel"), artifact_sha256: sha("art"), native_receipt_sha256: sha("nr"),
      controlling_principal: "p", installation_id: "i", grant_epoch: 1 } };
  const port = { hash: digest, readPlan: async () => structuredClone(plan), assertCurrent: async () => {},
    readOriginal: async () => original };
  const cert = Buffer.from("ab", "hex");
  const fileBytes = Buffer.from("-- spawn.delta-w6-certificate.v1 ab\n");
  const change = { path: "ArkLib/Research/ProximityGap/X.lean", bytes: fileBytes.length, after_sha256: sha(fileBytes) };
  const evidence = { verification: { profile: DELTA_RISC_ZERO_PROFILE, rule: "spawn.check.delta-w6-collinear.v1",
    check_outcome: "pass", input_sha256: sha(cert), receipt_sha256: sha("proof") }, input_sha256: sha(cert),
    envelope_sha256: sha("env"), candidate_sha256: sha("cand"), assignment: {} };
  const link = { fence: "f", native_fence: "nf", checkout_fence: "cf", delivery_id: "d1", stage_record_sha256: digest(evidence),
    native_original_key: request.original_key, native_request_sha256: original.request_sha256,
    native_selection_sha256: digest(original.selection), native_release_sha256: sha("rel"),
    source_receipt_sha256: sha("src"), path: change.path };
  const inserted: unknown[][] = [];
  const stageEvidence = {
    store: { atomic: (f: () => unknown) => f(), sql: { exec: (q: string, ...a: unknown[]) => {
      if (q.startsWith("INSERT")) inserted.push(a); return []; } } },
    historicalFence: () => ({ record_sha256: link.stage_record_sha256 }),
    reverify: async () => evidence,
  };
  const selection = { mission_sha256: plan.mission_sha256, target_sha256: plan.target_sha256,
    source_binding_sha256: plan.source_binding_sha256, checker_policy_sha256: sha("h"), statement_sha256: sha("i"),
    imports_sha256: sha("j"), axiom_policy_sha256: sha("k"), claim_strength: "x", repository: "repo", repository_id: "rid",
    base: { commit: "0".repeat(40) }, changes: [change] };
  const journal = new NativeDeltaW6Attribution({ stageEvidence, missionPort: port,
    recoverCandidateCheckout: async () => ({ candidate: structuredClone(original.selection.candidate),
      receipt: { source_receipt_sha256: sha("src"), selection_sha256: sha("sel") } }),
    resolveCheckout: async () => { mutateDuringCheckout(original);
      return { selection, expectedReceipt: { source_receipt_sha256: sha("src"), selection_sha256: sha("sel") }, fileBytes, checkoutRoot: "/x" }; },
    resolveLink: () => link });
  return { journal, request, inserted };
}

test("an unchanged live original still attaches", async () => {
  const h = harness(() => {});
  const record = await h.journal.attach({}, h.request);
  expect(record.native_id).toBe("native-A");
});

test("an original the host changes in place during the checkout is refused", async () => {
  const h = harness(o => { o.native_id = "native-B"; });
  await expect(h.journal.attach({}, h.request)).rejects.toThrow(/native original changed/);
  expect(h.inserted).toHaveLength(0);
});

test("a selection the host changes in place during the checkout is refused", async () => {
  const h = harness(o => { o.selection.release_sha256 = sha("other-release"); });
  await expect(h.journal.attach({}, h.request)).rejects.toThrow(/native original changed/);
  expect(h.inserted).toHaveLength(0);
});
