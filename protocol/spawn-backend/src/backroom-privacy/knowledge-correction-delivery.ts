/** Private host boundary. Notice and receipt authentication belong to the canonical
 * authority, not to the transport or the caller. No donor-facing descendant list. */
export type CorrectionScope = Readonly<{ownerId: string; projectId: string; childId: string}>;
export type CorrectionPacket = Readonly<{
  deliveryId: string;
  recipient: CorrectionScope;
  noticeDigest: string;
  noticeBytes: Uint8Array;
}>;
export type CorrectionClaim = Readonly<{packet: CorrectionPacket; fence: string}>;
export type CorrectionReceipt = Readonly<{
  deliveryId: string;
  recipient: CorrectionScope;
  noticeDigest: string;
  outcome: "recorded";
  receiptDigest: string;
}>;
export interface CorrectionDeliveryPort {
  // Claim an original from the durable scoped queue, or recover an expired lease.
  claim(): Promise<CorrectionClaim | null>;
  // Recheck destination, current delivery authority and lease at actual dispatch.
  // Receiver atomically records notice and quarantine, then returns its original
  // authenticated receipt. Lost acknowledgement must not apply a second notice.
  dispatch(claim: CorrectionClaim): Promise<unknown>;
  // Verify native receipt authenticity, not just its echoed fields.
  authenticate(claim: CorrectionClaim, receipt: CorrectionReceipt): Promise<boolean>;
  // Both operations compare the exact current fence; stale workers do not mutate.
  complete(claim: CorrectionClaim, receipt: CorrectionReceipt): Promise<boolean>;
  retry(claim: CorrectionClaim): Promise<boolean>;
  // Invalid retained bytes require operator recovery, never automatic replacement.
  hold(claim: CorrectionClaim): Promise<boolean>;
}
export type DeliveryStep = "idle" | "recorded" | "retry" | "held" | "unknown" | "stale";
const opaque = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
function snapshotDataFields<K extends string>(v: unknown, keys: readonly K[]): Record<K, unknown> | null {
  try {
    if (v === null || typeof v !== "object" || Array.isArray(v) || Reflect.ownKeys(v).length !== keys.length) {
      return null;
    }
    const out = Object.create(null) as Record<K, unknown>;
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if (!desc?.enumerable || !("value" in desc)) return null;
      out[key] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}
function snapshotScope(v: unknown): CorrectionScope | null {
  const s = snapshotDataFields(v, ["ownerId", "projectId", "childId"]);
  if (!s || !opaque(s.ownerId) || !opaque(s.projectId) || !opaque(s.childId)) return null;
  return { ownerId: s.ownerId, projectId: s.projectId, childId: s.childId };
}
function scope(v: unknown): v is CorrectionScope {
  return snapshotScope(v) !== null;
}
function sameScope(a: CorrectionScope,b: CorrectionScope): boolean {
  return a.ownerId === b.ownerId && a.projectId === b.projectId && a.childId === b.childId;
}
function receiptFor(v: unknown,p: CorrectionPacket): CorrectionReceipt | null {
  const r = snapshotDataFields(v, ["deliveryId", "recipient", "noticeDigest", "outcome", "receiptDigest"]);
  if (!r) return null;
  const recipient = snapshotScope(r.recipient);
  if (r.deliveryId !== p.deliveryId || !recipient || !sameScope(recipient, p.recipient) ||
      r.noticeDigest !== p.noticeDigest || r.outcome !== "recorded" || !digest(r.receiptDigest)) return null;
  return {
    deliveryId: r.deliveryId,
    recipient,
    noticeDigest: r.noticeDigest,
    outcome: "recorded",
    receiptDigest: r.receiptDigest,
  };
}
async function sha256(bytes: Uint8Array): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256",new Uint8Array(bytes));
  return [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2,"0")).join("");
}
/** Bounded single-step worker. Unknown durable outcomes are never reported as
 * delivered; a later invocation reclaims the original through the host lease. */
export async function deliverCorrection(port: CorrectionDeliveryPort): Promise<DeliveryStep> {
  const retained = await port.claim();
  if (!retained) return "idle";
  // A retained row written with a value structuredClone cannot copy (a
  // function, a symbol) is malformed retained state, not a worker crash:
  // hold the original for operator recovery, like every other invalid
  // claim, instead of throwing on every reclaim of the same lease.
  let claim: CorrectionClaim;
  try { claim = structuredClone(retained); }
  catch {
    try { return (await port.hold(retained)) === true ? "held" : "stale"; } catch { return "unknown"; }
  }
  const claimFields = snapshotDataFields(claim, ["packet", "fence"]);
  const p = claimFields ? snapshotDataFields(claimFields.packet, ["deliveryId", "recipient", "noticeDigest", "noticeBytes"]) : null;
  const recipient = p ? snapshotScope(p.recipient) : null;
  if (!claimFields || !p || !recipient ||
      !opaque(claimFields.fence) || !opaque(p.deliveryId) || !digest(p.noticeDigest) ||
      !(p.noticeBytes instanceof Uint8Array) || p.noticeBytes.byteLength < 1 || p.noticeBytes.byteLength > 65536) {
    try { return (await port.hold(structuredClone(claim))) === true ? "held" : "stale"; } catch { return "unknown"; }
  }
  const noticeBytes = new Uint8Array(p.noticeBytes);
  const sanitizedClaim: CorrectionClaim = {
    fence: claimFields.fence,
    packet: {
      deliveryId: p.deliveryId,
      recipient,
      noticeDigest: p.noticeDigest,
      noticeBytes,
    },
  };
  if (await sha256(noticeBytes) !== sanitizedClaim.packet.noticeDigest) {
    try { return (await port.hold(structuredClone(sanitizedClaim))) === true ? "held" : "stale"; } catch { return "unknown"; }
  }
  const retry = async (): Promise<DeliveryStep> => {
    try { return (await port.retry(structuredClone(sanitizedClaim))) === true ? "retry" : "stale"; } catch { return "unknown"; }
  };
  let receipt: CorrectionReceipt | null;
  try {
    receipt = receiptFor(await port.dispatch(structuredClone(sanitizedClaim)), sanitizedClaim.packet);
    if (!receipt || (await port.authenticate(structuredClone(sanitizedClaim), structuredClone(receipt))) !== true) return retry();
  } catch { return retry(); }
  // If completion may already have committed, do not attempt another mutation.
  try { return (await port.complete(structuredClone(sanitizedClaim), receipt)) === true ? "recorded" : "stale"; }
  catch { return "unknown"; }
}

/** A canonical local identity, independent of a release-specific blinded alias. */
export type LineageRecord = Readonly<{revision: string; aliases: readonly string[]; dependsOn: readonly string[]}>;
export type CorrectionMapping = {state: "resolved"; affected: string[]} | {state: "unknown"};
// A complete authenticated graph is supplied by the native lineage store, never
// by the donor. A missing dependency, cycle or over-cap graph cannot prove safety.
export function mapCorrection(records: readonly LineageRecord[], target: string): CorrectionMapping {
  const unknown = (): CorrectionMapping => ({state:"unknown"});
  if (!digest(target) || !Array.isArray(records) || records.length > 4096) return unknown();
  const canonical = new Map<string,LineageRecord>(), aliases = new Map<string,string>();
  const snapshotted: LineageRecord[] = [];
  let edges = 0, aliasCount = 0;
  for (let i = 0; i < records.length; i++) {
    if (!Object.hasOwn(records, i)) return unknown();
    const fields = snapshotDataFields(records[i], ["revision", "aliases", "dependsOn"]);
    if (!fields ||
        !digest(fields.revision) || canonical.has(fields.revision) ||
        !Array.isArray(fields.aliases) || fields.aliases.length > 128 ||
        !Array.isArray(fields.dependsOn) || fields.dependsOn.length > 128) return unknown();
    aliasCount += fields.aliases.length + 1;
    if (aliasCount > 32768) return unknown();
    const revision = fields.revision;
    if (aliases.has(revision)) return unknown();
    aliases.set(revision, revision);
    const copiedAliases: string[] = [];
    for (let j = 0; j < fields.aliases.length; j++) {
      if (!Object.hasOwn(fields.aliases, j)) return unknown();
      const desc = Object.getOwnPropertyDescriptor(fields.aliases, j);
      if (!desc?.enumerable || !("value" in desc)) return unknown();
      const alias = desc.value;
      if (!digest(alias) || aliases.has(alias)) return unknown();
      aliases.set(alias, revision);
      copiedAliases.push(alias);
    }
    edges += fields.dependsOn.length;
    if (edges > 32768) return unknown();
    const copiedDependsOn: string[] = [];
    for (let j = 0; j < fields.dependsOn.length; j++) {
      if (!Object.hasOwn(fields.dependsOn, j)) return unknown();
      const desc = Object.getOwnPropertyDescriptor(fields.dependsOn, j);
      if (!desc?.enumerable || !("value" in desc) || typeof desc.value !== "string") return unknown();
      copiedDependsOn.push(desc.value);
    }
    const snap: LineageRecord = { revision, aliases: copiedAliases, dependsOn: copiedDependsOn };
    canonical.set(revision, snap);
    snapshotted.push(snap);
  }
  const children = new Map<string,string[]>(), indegree = new Map<string,number>();
  for (const record of snapshotted) {
    const parents = new Set<string>();
    for (let j = 0; j < record.dependsOn.length; j++) {
      const dependency = record.dependsOn[j]!;
      const parent = aliases.get(dependency);
      if (!parent || parents.has(parent)) return unknown();
      parents.add(parent);
      const list = children.get(parent) ?? [];
      list.push(record.revision);children.set(parent,list);
    }
    indegree.set(record.revision,parents.size);
  }
  const queue = [...indegree].filter(([,n])=>n===0).map(([key])=>key);
  for (let i=0;i<queue.length;i++) for (const child of children.get(queue[i]!) ?? []) {
    const n=indegree.get(child)!-1;indegree.set(child,n);if(n===0)queue.push(child);
  }
  if (queue.length!==canonical.size) return unknown();
  const root=aliases.get(target);
  if (!root) return unknown();
  const affected=new Set([root]), pending=[root];
  for(let i=0;i<pending.length;i++) for(const child of children.get(pending[i]!)??[]) {
    if(!affected.has(child)){affected.add(child);pending.push(child);}
  }
  // Return local pins only to the trusted recipient, never through an external API.
  return {state:"resolved",affected:[...affected].flatMap(key=>[key,...canonical.get(key)!.aliases]).sort()};
}

export type ReuseFence = Readonly<{scope:CorrectionScope; candidate:string; epoch:number; sources:readonly string[]}>;
export type CurrentCorrectionStatus = Readonly<ReuseFence & {state:"current"|"blocked"|"unknown"}>;
/** Local predicate, not a grant. Host checks authoritative status and consumes
 * this fence atomically with retrieval/admission; never cache an allow decision. */
export function correctionFenceAllows(expected: ReuseFence, status: CurrentCorrectionStatus | null): boolean {
  if (!expected || typeof expected !== "object" || Array.isArray(expected) ||
      !status || typeof status !== "object" || Array.isArray(status) || status.state!=="current" ||
      !scope(expected.scope) || !scope(status.scope) ||
      !sameScope(expected.scope,status.scope) || !digest(expected.candidate) || status.candidate!==expected.candidate ||
      !Number.isSafeInteger(expected.epoch) || expected.epoch<0 || expected.epoch!==status.epoch ||
      !Array.isArray(expected.sources) || !Array.isArray(status.sources) ||
      expected.sources.length<1 || expected.sources.length>128 || expected.sources.length!==status.sources.length) return false;
  for (let i = 0; i < expected.sources.length; i++) {
    if (!Object.hasOwn(expected.sources, i) || !Object.hasOwn(status.sources, i)) return false;
    const pin = expected.sources[i];
    if (!digest(pin) || (i > 0 && !(expected.sources[i-1]! < pin)) || status.sources[i] !== pin) return false;
  }
  return true;
}
