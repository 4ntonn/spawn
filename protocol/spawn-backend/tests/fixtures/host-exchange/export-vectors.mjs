import { createHash } from "node:crypto";
import * as api from "../../../src/core/research-exchange.mjs";
import { conformanceCases } from "../research-exchange-conformance.mjs";

// Observe the existing reference fixture, not an alternate wire specification.
// A captured valid wire envelope is not an approved native operation.
const artifacts = new Map();
let captured = [];
const hash = async text => {
  const digest = "sha256:" + createHash("sha256").update(text, "utf8").digest("hex");
  if (text.startsWith("theorem ")) artifacts.set(digest, text);
  return digest;
};
const observer = {
  ...api,
  async verifyEnvelope(raw, sha256) {
    const verified = await api.verifyEnvelope(raw, sha256);
    captured.push({...verified, original_scope: api.originalScope(verified.envelope)});
    return verified;
  },
};
const vectors = {};
const cases = conformanceCases(observer, hash);
for (const test of cases) {
  captured = [];
  await test.run();
  if (test.name.startsWith("four-room collaboration")) {
    vectors.candidate = captured.find(v => v.envelope.thread_id === "main" && v.envelope.payload.kind === "candidate");
    vectors.selected = captured.find(v => v.envelope.thread_id === "review" && v.envelope.payload.kind === "request");
  }
  if (test.name.startsWith("replay,")) {
    vectors.original = captured[0];
    vectors.changed = captured.find(v => v.envelope.message_id === "changed");
  }
}
for (const key of ["candidate", "selected", "original", "changed"]) {
  if (!vectors[key]) throw Error("Missing reference vector: " + key);
}
vectors.bytes = artifacts.get(vectors.candidate.envelope.payload.candidate.source.sha256);
if (typeof vectors.bytes !== "string") throw Error("Missing selected bytes");
console.error("Reference fixture groups passed:", cases.length);
console.log(JSON.stringify(vectors));
