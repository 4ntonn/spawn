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
function exact(v: unknown, keys: readonly string[]): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
}
function scope(v: unknown): v is CorrectionScope {
  return exact(v,["ownerId","projectId","childId"]) && opaque(v.ownerId) && opaque(v.projectId) && opaque(v.childId);
}
function sameScope(a: CorrectionScope,b: CorrectionScope): boolean {
  return a.ownerId === b.ownerId && a.projectId === b.projectId && a.childId === b.childId;
}
function receiptFor(v: unknown,p: CorrectionPacket): CorrectionReceipt | null {
  if (!exact(v,["deliveryId","recipient","noticeDigest","outcome","receiptDigest"]) ||
      v.deliveryId !== p.deliveryId || !scope(v.recipient) || !sameScope(v.recipient,p.recipient) ||
      v.noticeDigest !== p.noticeDigest || v.outcome !== "recorded" || !digest(v.receiptDigest)) return null;
  return structuredClone(v) as CorrectionReceipt;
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
  const claim = structuredClone(retained), p = claim.packet;
  const retry = async (): Promise<DeliveryStep> => {
    try { return await port.retry(structuredClone(claim)) ? "retry" : "stale"; } catch { return "unknown"; }
  };
  if (!opaque(claim.fence) || p === null || typeof p !== "object" || !opaque(p.deliveryId) || !scope(p.recipient) || !digest(p.noticeDigest) ||
      !(p.noticeBytes instanceof Uint8Array) || p.noticeBytes.byteLength < 1 || p.noticeBytes.byteLength > 65536 ||
      await sha256(p.noticeBytes) !== p.noticeDigest) {
    try { return await port.hold(structuredClone(claim)) ? "held" : "stale"; } catch { return "unknown"; }
  }
  let receipt: CorrectionReceipt | null;
  try {
    receipt = receiptFor(await port.dispatch(structuredClone(claim)),p);
    if (!receipt || !await port.authenticate(structuredClone(claim),structuredClone(receipt))) return retry();
  } catch { return retry(); }
  // If completion may already have committed, do not attempt another mutation.
  try { return await port.complete(structuredClone(claim),receipt) ? "recorded" : "stale"; }
  catch { return "unknown"; }
}

/** A canonical local identity, independent of a release-specific blinded alias. */
export type LineageRecord = Readonly<{revision: string; aliases: readonly string[]; dependsOn: readonly string[]}>;
export type CorrectionMapping = {state: "resolved"; affected: string[]} | {state: "unknown"};
// A complete authenticated graph is supplied by the native lineage store, never
// by the donor. A missing dependency, cycle or over-cap graph cannot prove safety.
export function mapCorrection(records: readonly LineageRecord[], target: string): CorrectionMapping {
  const unknown = (): CorrectionMapping => ({state:"unknown"});
  if (!digest(target) || records.length > 4096) return unknown();
  const canonical = new Map<string,LineageRecord>(), aliases = new Map<string,string>();
  let edges = 0, aliasCount = 0;
  for (const record of records) {
    if (!digest(record.revision) || canonical.has(record.revision) || record.aliases.length > 128 || record.dependsOn.length > 128) return unknown();
    aliasCount += record.aliases.length + 1;
    if (aliasCount > 32768) return unknown();
    canonical.set(record.revision,record);
    for (const alias of [record.revision,...record.aliases]) {
      if (!digest(alias) || aliases.has(alias)) return unknown();
      aliases.set(alias,record.revision);
    }
    edges += record.dependsOn.length;
    if (edges > 32768) return unknown();
  }
  const children = new Map<string,string[]>(), indegree = new Map<string,number>();
  for (const record of records) {
    const parents = new Set<string>();
    for (const dependency of record.dependsOn) {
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
  if (!status || status.state!=="current" || !scope(expected.scope) || !scope(status.scope) ||
      !sameScope(expected.scope,status.scope) || !digest(expected.candidate) || status.candidate!==expected.candidate ||
      !Number.isSafeInteger(expected.epoch) || expected.epoch<0 || expected.epoch!==status.epoch ||
      expected.sources.length<1 || expected.sources.length>128 || expected.sources.length!==status.sources.length) return false;
  return expected.sources.every((pin,i)=>digest(pin) && (i===0 || expected.sources[i-1]!<pin) && status.sources[i]===pin);
}
