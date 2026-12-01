import assert from "node:assert/strict";
import test from "node:test";
import { readReleaseCatalog, makeReleasePreviewRequest, readReleasePreview } from "../src/features/rooms/knowledgeReleasePreview.ts";

const now = 1796060000000;
const source = { ownerId: "donor", projectId: "project-a", roomId: "room-a", roomRevision: 12, workflow: { libraryId: "library-1", definitionHash: "sha256:" + "a".repeat(64) } };
const fixture = () => ({
  source: structuredClone(source), catalogId: "catalog-1", expiresAt: now + 60000,
  offers: [{ offerId: "offer-1", recipient: { ownerId: "recipient", projectId: "project-b", label: "Project B" }, mode: "accepted_knowledge", purpose: "derive", items: [
    { selectionId: "workflow-1", kind: "workflow", label: "Saved review workflow", revision: "1", bindingDigest: "b".repeat(64), dependencies: [], libraryId: "library-1", definitionHash: "sha256:" + "a".repeat(64) },
    { selectionId: "knowledge-1", kind: "knowledge", label: "Accepted review procedure", revision: "2", bindingDigest: "c".repeat(64), dependencies: ["workflow-1"] },
  ] }],
});
const catalog = () => readReleaseCatalog(fixture(), source, now);
const selected = ["workflow-1", "knowledge-1"];
const request = () => makeReleasePreviewRequest(catalog(), "offer-1", selected, now);
const preview = () => ({ request: request(), manifestSha256: "d".repeat(64), expiresAt: now + 30000, state: "preview_only", childState: "inactive" });
const verify = value => readReleasePreview(value, request(), now, now + 60000);

test("explicit selection is sorted and bound to exact source, recipient and digests", () => {
  const result = request();
  assert.deepEqual(result.source, source);
  assert.deepEqual(result.recipient, { ownerId: "recipient", projectId: "project-b" });
  assert.deepEqual(result.selection.map(item => item.selectionId), ["knowledge-1", "workflow-1"]);
  assert.equal(result.selection[1].bindingDigest, "b".repeat(64));
  assert.deepEqual(makeReleasePreviewRequest(catalog(), "offer-1", [...selected].reverse(), now), result);
});
test("catalog snapshot cannot change through parent mutation", () => {
  const raw = fixture(), frozen = readReleaseCatalog(raw, source, now);
  raw.offers[0].items[0].bindingDigest = "e".repeat(64);
  raw.source.roomRevision++;
  assert.deepEqual(makeReleasePreviewRequest(frozen, "offer-1", selected, now), request());
});
test("wrong owner, project, room, revision and saved definition fail", () => {
  for (const [key, value] of [["ownerId", "other"], ["projectId", "other"], ["roomId", "other"], ["roomRevision", 13], ["workflow", { libraryId: "library-1", definitionHash: "sha256:" + "f".repeat(64) }]]) {
    const raw = fixture(); raw.source[key] = value;
    assert.throws(() => readReleaseCatalog(raw, source, now));
  }
});
test("expired catalog cannot produce a request", () => {
  const raw = fixture(); raw.expiresAt = now;
  assert.throws(() => readReleaseCatalog(raw, source, now));
  assert.throws(() => makeReleasePreviewRequest(catalog(), "offer-1", selected, now + 60000));
});
test("missing, duplicate and unoffered selection fails", () => {
  for (const invalid of [[], ["knowledge-1"], ["workflow-1"], ["workflow-1", "workflow-1"], [...selected, "unoffered"]]) {
    assert.throws(() => makeReleasePreviewRequest(catalog(), "offer-1", invalid, now));
  }
  assert.throws(() => makeReleasePreviewRequest(catalog(), "other-offer", selected, now));
});
test("selected workflow must match the immutable library entry", () => {
  const raw = fixture(); raw.offers[0].items[0].definitionHash = "sha256:" + "f".repeat(64);
  assert.throws(() => makeReleasePreviewRequest(readReleaseCatalog(raw, source, now), "offer-1", selected, now));
});
test("cycles, duplicate IDs and missing dependencies fail catalog decoding", () => {
  for (const change of [raw => raw.offers[0].items[0].dependencies.push("knowledge-1"), raw => raw.offers[0].items[0].dependencies.push("missing"), raw => raw.offers[0].items.push(raw.offers[0].items[0]), raw => raw.offers.push(raw.offers[0])]) {
    const raw = fixture(); change(raw);
    assert.throws(() => readReleaseCatalog(raw, source, now));
  }
});
test("team workflow mode never silently includes knowledge", () => {
  const raw = fixture(); raw.offers[0].mode = "team_workflow";
  assert.throws(() => readReleaseCatalog(raw, source, now));
  raw.offers[0].items.pop();
  assert.equal(makeReleasePreviewRequest(readReleaseCatalog(raw, source, now), "offer-1", ["workflow-1"], now).mode, "team_workflow");
});
test("preview accepts only the same request and inactive state", () => {
  assert.deepEqual(verify(preview()), preview());
  const changes = [p => p.request.recipient.ownerId = "other", p => p.request.recipient.projectId = "other", p => p.request.purpose = "review", p => p.request.selection[0].bindingDigest = "e".repeat(64), p => p.request.selection.reverse(), p => p.request.source.roomRevision++, p => p.childState = "active", p => p.state = "ready", p => p.manifestSha256 = "not-a-digest"];
  for (const change of changes) { const value = preview(); change(value); assert.throws(() => verify(value)); }
});
test("preview cannot outlive the catalog or be already expired", () => {
  for (const expiry of [now, now + 60001]) { const value = preview(); value.expiresAt = expiry; assert.throws(() => verify(value)); }
});
test("unknown authority or excluded fields are not accepted as preview metadata", () => {
  const value = preview(); value.payerAuthority = true;
  assert.throws(() => verify(value));
  const raw = fixture(); raw.offers[0].items[0].credentials = "synthetic";
  assert.throws(() => readReleaseCatalog(raw, source, now));
});

test("native saved definition hash is preserved and never substituted for portable binding digest", () => {
  const result = request();
  assert.equal(result.source.workflow.definitionHash, "sha256:" + "a".repeat(64));
  assert.equal(result.selection[1].bindingDigest, "b".repeat(64));
  for (const value of ["a".repeat(64), "sha256:" + "A".repeat(64), "sha512:" + "a".repeat(64)]) {
    const raw = fixture(); raw.source.workflow.definitionHash = value;
    assert.throws(() => readReleaseCatalog(raw, raw.source, now));
    const altered = fixture(); altered.offers[0].items[0].definitionHash = value;
    assert.throws(() => readReleaseCatalog(altered, source, now));
  }
  const raw = fixture(); raw.offers[0].items[0].bindingDigest = raw.source.workflow.definitionHash;
  assert.throws(() => readReleaseCatalog(raw, source, now));
});
