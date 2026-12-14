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
// A label is shown to the recipient when they review what is being released:
// a lone surrogate has no UTF-8 encoding, and a format or control character
// (bidi overrides and isolates, zero-width marks, other Cf/Cc) can spoof what
// the item is. The same rule as commissioning's bounded text — except
// U+200C (ZWNJ) and U+200D (ZWJ), ordinary script shaping in Persian
// and Arabic writing, not direction overrides. The C0 range is whole
// (\x00-\x1f): a label is a single-line display string, so tab,
// newline and CR have no legitimate use in it and could fake an
// extra line in the recipient's review display. U+2028/U+2029 are
// neither Cf nor Cc, but they are line/paragraph separators with the
// same single-line display effect, so they are refused too.
const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
const FORBIDDEN_TEXT_CHARS = /(?![\u200C\u200D])[\p{Cf}\x00-\x1f\x7f-\x9f\u2028\u2029]/u;
const label = (x: unknown): x is string => typeof x === "string" &&
  // Nonblank means visible content: strip the blank-rendering characters
  // from the validation copy only — the allowed joiners U+200C/U+200D (via
  // the default-ignorable property, which also covers them) plus the blank
  // fillers outside that property (U+2800 Braille blank, U+115F/U+3164/
  // U+FFA0 Hangul fillers): a label made only of them is blank, so it would
  // render as nothing in the recipient's review display — while Persian/
  // Arabic shaping inside visible text keeps working. Same rule as
  // commissioning's bounded text and the model catalogue's reason guard.
  // Non-spacing and enclosing combining marks (Mn/Me) only modify a base
  // character, so a label of nothing but lone marks (e.g. U+0301, U+20D0)
  // likewise names nothing in the review display; strip them from the
  // validation copy too, so a mark on a visible base (cafe\u0301) stays
  // accepted and stored unchanged. Spacing marks (Mc) are not stripped.
  x.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115F\u3164\uFFA0]/gu, "").trim().length > 0 && x.length <= 160 &&
  !LONE_SURROGATE.test(x) && !FORBIDDEN_TEXT_CHARS.test(x);
const instant = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
function isPlainObject(x: unknown): x is Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}
function denseArray(x: unknown): x is unknown[] {
  if (!Array.isArray(x)) return false;
  for (let i = 0; i < x.length; i++) if (!Object.hasOwn(x, i)) return false;
  return true;
}
function record(x: unknown, required: string[], optional: string[] = []): x is Record<string, unknown> {
  return isPlainObject(x) &&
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
      !denseArray(x.dependencies) || x.dependencies.length > 128 || !x.dependencies.every(id) ||
      new Set(x.dependencies).size !== x.dependencies.length) return false;
  if (x.kind === "workflow") return id(x.libraryId) && libraryDigest(x.definitionHash);
  return (x.kind === "knowledge" || x.kind === "asset" || x.kind === "agent_definition") &&
    !Object.hasOwn(x,"libraryId") && !Object.hasOwn(x,"definitionHash");
}
function offer(x: unknown): x is ReleaseOffer {
  if (!record(x,["offerId","recipient","mode","purpose","items"]) || !id(x.offerId) ||
      !recipient(x.recipient,true) || !mode(x.mode) || !purpose(x.purpose) ||
      !denseArray(x.items) || x.items.length < 1 || x.items.length > 128 || !x.items.every(item)) return false;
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
function safeClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return fail();
  }
}
export function readReleaseCatalog(raw: unknown, expected: ReleaseSource, now: number): ReleaseCatalog {
  if (!instant(now)) return fail();
  const data = safeClone(raw);
  const expectedSource = safeClone(expected);
  if (!source(expectedSource) || !record(data,["source","catalogId","expiresAt","offers"]) ||
      !source(data.source) || releaseSourceKey(data.source) !== releaseSourceKey(expectedSource) ||
      !id(data.catalogId) || !instant(data.expiresAt) || data.expiresAt <= now ||
      !denseArray(data.offers) || data.offers.length > 32 || !data.offers.every(offer) ||
      data.offers.some(o => o.recipient.ownerId === data.source.ownerId && o.recipient.projectId === data.source.projectId) ||
      new Set(data.offers.map(o => o.offerId)).size !== data.offers.length) return fail();
  return data as ReleaseCatalog;
}
export function makeReleasePreviewRequest(catalog: ReleaseCatalog, offerId: string, selected: string[], now: number): ReleasePreviewRequest {
  if (!instant(now) || typeof offerId !== "string") return fail();
  // An offer carries at most 128 items and a preview request at most 128
  // selections, so a longer list can never succeed; refuse it by length
  // before cloning or scanning caller-controlled elements.
  let overlong: boolean;
  try {
    overlong = Array.isArray(selected) && selected.length > 128;
  } catch {
    // Array.isArray itself throws on a revoked proxy, and a hostile proxy
    // can throw from its length trap; both must surface as the stable
    // release-preview failure, not a native TypeError.
    return fail();
  }
  if (overlong) return fail();
  const c = safeClone(catalog);
  const sel = safeClone(selected);
  if (!record(c,["source","catalogId","expiresAt","offers"]) || !source(c.source) || !id(c.catalogId) ||
      !instant(c.expiresAt) || c.expiresAt <= now || !denseArray(c.offers) || c.offers.length > 32 ||
      !c.offers.every(offer) || c.offers.some(o => o.recipient.ownerId === c.source.ownerId && o.recipient.projectId === c.source.projectId) ||
      new Set(c.offers.map(o => o.offerId)).size !== c.offers.length ||
      !denseArray(sel) || !sel.every(s => typeof s === "string")) return fail();
  const matchedOffer = c.offers.find(o => o.offerId === offerId);
  if (!matchedOffer || !sel.length || new Set(sel).size !== sel.length) return fail();
  const items = matchedOffer.items.filter(i => sel.includes(i.selectionId));
  if (items.length !== sel.length || items.some(i => i.dependencies.some(d => !sel.includes(d)))) return fail();
  if (matchedOffer.mode === "accepted_knowledge" && !items.some(i => i.kind === "knowledge")) return fail();
  if (matchedOffer.mode === "team_workflow" && !items.some(i => i.kind === "workflow" || i.kind === "agent_definition")) return fail();
  const workflow = c.source.workflow;
  if (workflow && !items.some(i => i.kind === "workflow" && i.libraryId === workflow.libraryId && i.definitionHash === workflow.definitionHash)) return fail();
  return {
    source: c.source, catalogId: c.catalogId, offerId,
    recipient: { ownerId: matchedOffer.recipient.ownerId, projectId: matchedOffer.recipient.projectId },
    mode: matchedOffer.mode, purpose: matchedOffer.purpose,
    selection: items.map(i => ({ selectionId: i.selectionId, bindingDigest: i.bindingDigest })).sort((a,b) => a.selectionId < b.selectionId ? -1 : a.selectionId > b.selectionId ? 1 : 0),
  };
}
function requestKey(x: unknown): string {
  if (!record(x,["source","catalogId","offerId","recipient","mode","purpose","selection"]) ||
      !source(x.source) || !id(x.catalogId) || !id(x.offerId) || !recipient(x.recipient,false) ||
      !mode(x.mode) || !purpose(x.purpose) || !denseArray(x.selection) ||
      x.selection.length < 1 || x.selection.length > 128 ||
      !x.selection.every(i => record(i,["selectionId","bindingDigest"]) && id(i.selectionId) && digest(i.bindingDigest)) ||
      new Set(x.selection.map(i => (i as { selectionId: string }).selectionId)).size !== x.selection.length) return fail();
  const req = x as ReleasePreviewRequest;
  return JSON.stringify([releaseSourceKey(req.source),req.catalogId,req.offerId,req.recipient.ownerId,req.recipient.projectId,req.mode,req.purpose,req.selection.map(i => [i.selectionId,i.bindingDigest])]);
}
export function readReleasePreview(raw: unknown, request: ReleasePreviewRequest, now: number, catalogExpiry: number): ReleasePreview {
  if (!instant(now) || !instant(catalogExpiry)) return fail();
  const data = safeClone(raw);
  const expectedRequest = safeClone(request);
  if (!record(data,["request","manifestSha256","expiresAt","state","childState"]) ||
      data.state !== "preview_only" || data.childState !== "inactive" ||
      !digest(data.manifestSha256) || !instant(data.expiresAt) || data.expiresAt <= now ||
      data.expiresAt > catalogExpiry || requestKey(data.request) !== requestKey(expectedRequest)) return fail();
  return data as ReleasePreview;
}
