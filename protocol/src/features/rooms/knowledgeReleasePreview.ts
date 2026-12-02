export type ReleaseMode = "team_workflow" | "accepted_knowledge";
export type ReleasePurpose = "derive" | "evaluate" | "retrieve" | "review";
export type ReleaseSource = {
  ownerId: string;
  projectId: string;
  roomId: string;
  roomRevision: number;
  workflow?: { libraryId: string; definitionHash: string };
};
type ReleaseItem = {
  selectionId: string;
  kind: "knowledge" | "asset" | "workflow" | "agent_definition";
  label: string;
  revision: string;
  bindingDigest: string;
  dependencies: string[];
  libraryId?: string;
  definitionHash?: string;
};
type ReleaseOffer = {
  offerId: string;
  recipient: { ownerId: string; projectId: string; label: string };
  mode: ReleaseMode;
  purpose: ReleasePurpose;
  items: ReleaseItem[];
};
export type ReleaseCatalog = {
  source: ReleaseSource;
  catalogId: string;
  expiresAt: number;
  offers: ReleaseOffer[];
};
export type ReleasePreviewRequest = {
  source: ReleaseSource;
  catalogId: string;
  offerId: string;
  recipient: { ownerId: string; projectId: string };
  mode: ReleaseMode;
  purpose: ReleasePurpose;
  selection: { selectionId: string; bindingDigest: string }[];
};
export type ReleasePreview = {
  request: ReleasePreviewRequest;
  manifestSha256: string;
  expiresAt: number;
  state: "preview_only";
  childState: "inactive";
};

/** Injected only by the authenticated native host. No commit or effect surface. */
export interface KnowledgeReleasePreviewPort {
  list(source: ReleaseSource, signal: AbortSignal): Promise<unknown>;
  preview(request: ReleasePreviewRequest, signal: AbortSignal): Promise<unknown>;
}
const id = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(x);
const digest = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);
// Native library hashes are domain-prefixed; portable binding/manifest digests are bare hex.
const libraryDigest = (x: unknown): x is string => typeof x === "string" && /^sha256:[a-f0-9]{64}$/.test(x);
const label = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0 && x.length <= 160;
const instant = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
function record(x: unknown, required: string[], optional: string[] = []): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x) &&
    required.every(key => Object.hasOwn(x, key)) &&
    Object.keys(x).every(key => required.includes(key) || optional.includes(key));
}
function source(x: unknown): x is ReleaseSource {
  return record(x, ["ownerId","projectId","roomId","roomRevision"], ["workflow"]) &&
    id(x.ownerId) && id(x.projectId) && id(x.roomId) && instant(x.roomRevision) &&
    (!Object.hasOwn(x,"workflow") || (record(x.workflow,["libraryId","definitionHash"]) &&
      id(x.workflow.libraryId) && libraryDigest(x.workflow.definitionHash)));
}
export function releaseSourceKey(x: ReleaseSource): string {
  return JSON.stringify([x.ownerId,x.projectId,x.roomId,x.roomRevision,x.workflow?.libraryId ?? null,x.workflow?.definitionHash ?? null]);
}
function recipient(x: unknown, withLabel: boolean): boolean {
  return record(x, withLabel ? ["ownerId","projectId","label"] : ["ownerId","projectId"]) &&
    id(x.ownerId) && id(x.projectId) && (!withLabel || label(x.label));
}
function mode(x: unknown): x is ReleaseMode {
  return x === "team_workflow" || x === "accepted_knowledge";
}
function purpose(x: unknown): x is ReleasePurpose {
  return x === "derive" || x === "evaluate" || x === "retrieve" || x === "review";
}
function item(x: unknown): x is ReleaseItem {
  if (!record(x,["selectionId","kind","label","revision","bindingDigest","dependencies"],["libraryId","definitionHash"]) ||
      !id(x.selectionId) || !label(x.label) || !id(x.revision) || !digest(x.bindingDigest) ||
      !Array.isArray(x.dependencies) || x.dependencies.length > 128 || !x.dependencies.every(id) ||
      new Set(x.dependencies).size !== x.dependencies.length) return false;
  if (x.kind === "workflow") return id(x.libraryId) && libraryDigest(x.definitionHash);
  return (x.kind === "knowledge" || x.kind === "asset" || x.kind === "agent_definition") &&
    !Object.hasOwn(x,"libraryId") && !Object.hasOwn(x,"definitionHash");
}
function offer(x: unknown): x is ReleaseOffer {
  if (!record(x,["offerId","recipient","mode","purpose","items"]) || !id(x.offerId) ||
      !recipient(x.recipient,true) || !mode(x.mode) || !purpose(x.purpose) ||
      !Array.isArray(x.items) || x.items.length < 1 || x.items.length > 128 || !x.items.every(item)) return false;
  const ids = new Set(x.items.map(i => i.selectionId));
  if (ids.size !== x.items.length || x.items.some(i => i.dependencies.some(d => !ids.has(d)))) return false;
  if (x.mode === "team_workflow" && x.items.some(i => i.kind === "knowledge")) return false;
  const items = new Map(x.items.map(i => [i.selectionId, i]));
  const done = new Set<string>(), visiting = new Set<string>();
  function visit(key: string): boolean {
    if (done.has(key)) return true;
    if (visiting.has(key)) return false;
    visiting.add(key);
    for (const dependency of items.get(key)!.dependencies) if (!visit(dependency)) return false;
    visiting.delete(key);
    done.add(key);
    return true;
  }
  return x.items.every(i => visit(i.selectionId));
}
function fail(): never { throw new Error("Release preview is unavailable or no longer current. Reload before trying again."); }
export function readReleaseCatalog(raw: unknown, expected: ReleaseSource, now: number): ReleaseCatalog {
  if (!instant(now) || !source(expected) || !record(raw,["source","catalogId","expiresAt","offers"]) ||
      !source(raw.source) || releaseSourceKey(raw.source) !== releaseSourceKey(expected) ||
      !id(raw.catalogId) || !instant(raw.expiresAt) || raw.expiresAt <= now ||
      !Array.isArray(raw.offers) || raw.offers.length > 32 || !raw.offers.every(offer) ||
      new Set(raw.offers.map(o => o.offerId)).size !== raw.offers.length) return fail();
  return structuredClone(raw) as ReleaseCatalog;
}
export function makeReleasePreviewRequest(catalog: ReleaseCatalog, offerId: string, selected: string[], now: number): ReleasePreviewRequest {
  if (!instant(now) || !instant(catalog.expiresAt) || catalog.expiresAt <= now) return fail();
  if (typeof offerId !== "string" || !Array.isArray(selected)) return fail();
  const offer = catalog.offers.find(o => o.offerId === offerId);
  if (!offer || !selected.length || new Set(selected).size !== selected.length) return fail();
  const items = offer.items.filter(i => selected.includes(i.selectionId));
  if (items.length !== selected.length || items.some(i => i.dependencies.some(d => !selected.includes(d)))) return fail();
  if (offer.mode === "accepted_knowledge" && !items.some(i => i.kind === "knowledge")) return fail();
  if (offer.mode === "team_workflow" && !items.some(i => i.kind === "workflow" || i.kind === "agent_definition")) return fail();
  const workflow = catalog.source.workflow;
  if (workflow && !items.some(i => i.kind === "workflow" && i.libraryId === workflow.libraryId && i.definitionHash === workflow.definitionHash)) return fail();
  return {
    source: structuredClone(catalog.source), catalogId: catalog.catalogId, offerId,
    recipient: { ownerId: offer.recipient.ownerId, projectId: offer.recipient.projectId },
    mode: offer.mode, purpose: offer.purpose,
    selection: items.map(i => ({ selectionId: i.selectionId, bindingDigest: i.bindingDigest })).sort((a,b) => a.selectionId < b.selectionId ? -1 : a.selectionId > b.selectionId ? 1 : 0),
  };
}
function requestKey(x: unknown): string {
  if (!record(x,["source","catalogId","offerId","recipient","mode","purpose","selection"]) ||
      !source(x.source) || !id(x.catalogId) || !id(x.offerId) || !recipient(x.recipient,false) ||
      !mode(x.mode) || !purpose(x.purpose) || !Array.isArray(x.selection) ||
      x.selection.length < 1 || x.selection.length > 128 ||
      !x.selection.every(i => record(i,["selectionId","bindingDigest"]) && id(i.selectionId) && digest(i.bindingDigest)) ||
      new Set(x.selection.map(i => (i as { selectionId: string }).selectionId)).size !== x.selection.length) return fail();
  const req = x as ReleasePreviewRequest;
  return JSON.stringify([releaseSourceKey(req.source),req.catalogId,req.offerId,req.recipient.ownerId,req.recipient.projectId,req.mode,req.purpose,req.selection.map(i => [i.selectionId,i.bindingDigest])]);
}
export function readReleasePreview(raw: unknown, request: ReleasePreviewRequest, now: number, catalogExpiry: number): ReleasePreview {
  if (!instant(now) || !instant(catalogExpiry) ||
      !record(raw,["request","manifestSha256","expiresAt","state","childState"]) ||
      raw.state !== "preview_only" || raw.childState !== "inactive" ||
      !digest(raw.manifestSha256) || !instant(raw.expiresAt) || raw.expiresAt <= now ||
      raw.expiresAt > catalogExpiry || requestKey(raw.request) !== requestKey(request)) return fail();
  return structuredClone(raw) as ReleasePreview;
}
