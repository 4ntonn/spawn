/**
 * S3 native coordinator boundary. Do not mount until the trusted native port
 * is implemented and reviewed against the exact Rings release selection.
 * No new authority, store, route, payer or resident enrollment lives here.
 */
export type ForkScope = Readonly<{ ownerId: string; projectId: string }>;
export type ForkRequest = Readonly<{ releaseId: string; manifestSha256: string }>;
export type ForkObject = Readonly<{
  selectionId: string;
  sha256: string;
  bytes: number;
}>;
export type ForkReservation = Readonly<{
  operationId: string;
  recipient: ForkScope;
  releaseId: string;
  manifestSha256: string;
  fence: string;
  objects: readonly ForkObject[];
}>;
export type ForkReply =
  | { state: "pending"; operationId?: string }
  | { state: "ready"; operationId: string; childId: string; active: false }
  | { state: "refused"; reason: "not_authorized" | "changed_request" | "invalid_selection" };
type ReservationResult = ForkReply | { state: "reserved"; reservation: ForkReservation };
type ObjectResult = { state: "available"; bytes: Uint8Array } | { state: "pending" } | { state: "refused" };
type StageResult = "staged" | "pending" | "refused";

/**
 * TRUSTED HOST ONLY. Scope is constructed from authenticated recipient principal,
 * not request JSON. Reserve atomically under (recipient owner, project, releaseId);
 * bind exact manifest digest, authorize source and recipient, resolve all immutable
 * selected records/rights and exclusions, and allocate exactly one fresh inactive
 * child identity/custody. Lost acknowledgements must recover the same reservation.
 *
 * Each read/stage/commit checks current grant, selection, recipient and fence.
 * Stage never grants authority or exposes a child. All effects are idempotent at
 * operationId + fence + selectionId. Commit atomically verifies staged bytes,
 * current rights, custody and inactive state. A lost commit acknowledgement is
 * recovered by reserveOrRead, not by creating another operation. Terminal status
 * disclosure is also authorized; a revoked caller must not receive private IDs.
 *
 * Implementation must use canonical stores, not a new authority registry.
 */
export interface KnowledgeForkPort {
  reserveOrRead(scope: ForkScope, request: ForkRequest): Promise<ReservationResult>;
  readSelected(reservation: ForkReservation, selection: ForkObject): Promise<ObjectResult>;
  stageSelected(reservation: ForkReservation, selection: ForkObject, bytes: Uint8Array): Promise<StageResult>;
  commitInactive(reservation: ForkReservation): Promise<ForkReply>;
  // Atomically refuse only the matching pending operation; recover a committed
  // original if commit already won. Never convert unknown outcome to refusal.
  refuseInvalid(reservation: ForkReservation): Promise<ForkReply>;
}

const opaque = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const record = (value: unknown): boolean => !!value && typeof value === "object" && !Array.isArray(value);
function snapshotDataFields<K extends string>(value: unknown, keys: readonly K[]): Record<K, unknown> | null {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value) || Reflect.ownKeys(value).length !== keys.length) {
      return null;
    }
    const out = Object.create(null) as Record<K, unknown>;
    for (const key of keys) {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      if (!desc?.enumerable || !("value" in desc)) return null;
      out[key] = desc.value;
    }
    return out;
  } catch {
    return null;
  }
}
function snapshotForkScope(value: unknown): ForkScope | null {
  const fields = snapshotDataFields(value, ["ownerId", "projectId"]);
  if (!fields || !opaque(fields.ownerId) || !opaque(fields.projectId)) return null;
  return Object.freeze({ ownerId: fields.ownerId, projectId: fields.projectId });
}
function snapshotForkRequest(value: unknown): ForkRequest | null {
  const fields = snapshotDataFields(value, ["releaseId", "manifestSha256"]);
  if (!fields || !opaque(fields.releaseId) || !hex(fields.manifestSha256)) return null;
  return Object.freeze({ releaseId: fields.releaseId, manifestSha256: fields.manifestSha256 });
}
export const MAX_FORK_OBJECT_BYTES = 16 * 1024 * 1024;
export const MAX_FORK_TOTAL_BYTES = 64 * 1024 * 1024;

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!;
const typedArraySet = typedArrayPrototype.set as (this: Uint8Array, array: ArrayLike<number>) => void;
function snapshotBytes(value: unknown, min: number, max: number): Uint8Array<ArrayBuffer> | null {
  try {
    if (typedArrayTag.call(value) !== "Uint8Array") return null;
    const length = typedArrayLength.call(value) as number;
    if (length < min || length > max) return null;
    const out = new Uint8Array(new ArrayBuffer(length));
    typedArraySet.call(out, value as Uint8Array);
    return out;
  } catch {
    return null;
  }
}

function validObjects(objects: readonly ForkObject[]): boolean {
  if (!Array.isArray(objects) || objects.length < 1 || objects.length > 128) return false;
  let previous = "", total = 0;
  for (let i = 0; i < objects.length; i++) {
    if (!Object.hasOwn(objects, i)) return false;
    const entry = objects[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        !opaque(entry.selectionId) || entry.selectionId <= previous ||
        !hex(entry.sha256) || !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < 0 || entry.bytes > MAX_FORK_OBJECT_BYTES) return false;
    previous = entry.selectionId;
    total += entry.bytes;
    if (total > MAX_FORK_TOTAL_BYTES) return false;
  }
  return true;
}
function sameScope(a: ForkScope, b: ForkScope): boolean {
  return record(a) && record(b) && a.ownerId === b.ownerId && a.projectId === b.projectId;
}
type RefusalReason = Extract<ForkReply, {state:"refused"}>["reason"];
function refused(reason: RefusalReason): ForkReply {
  return { state: "refused", reason };
}
// A host refusal is relayed only with one of the three public reasons; any
// other value is an unknown outcome, not a disclosure to the caller.
function hostRefusal(reason: unknown): ForkReply {
  if (reason !== "not_authorized" && reason !== "changed_request" && reason !== "invalid_selection")
    throw Error("FORK_REFUSAL_INVALID");
  return refused(reason);
}
function pending(r: ForkReservation): ForkReply {
  return { state: "pending", operationId: r.operationId };
}
async function sha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, "0")).join("");
}
function checkedReply(reply: ForkReply, reservation: ForkReservation): ForkReply {
  if (reply.state === "refused") return hostRefusal(reply.reason);
  if (reply.operationId !== reservation.operationId) throw Error("FORK_ORIGINAL_CHANGED");
  if (reply.state === "ready") {
    if (reply.active !== false || !opaque(reply.childId)) throw Error("FORK_CHILD_INVALID");
    return { state: "ready", operationId: reply.operationId, childId: reply.childId, active: false };
  }
  return pending(reservation);
}

/** Resume one bounded original. Unknown outcomes after reservation stay pending.
 * Unknown reservation outcomes propagate; caller retries the exact request.
 */
export async function coordinateKnowledgeFork(
  port: KnowledgeForkPort, scope: ForkScope, request: ForkRequest,
): Promise<ForkReply> {
  const recipient = snapshotForkScope(scope);
  const original = snapshotForkRequest(request);
  if (!recipient || !original) return refused("invalid_selection");
  const result = await port.reserveOrRead(recipient, original);
  if (!record(result)) return { state: "pending" };
  if (result.state === "refused") return hostRefusal(result.reason);
  if (result.state === "pending") return { state: "pending" };
  if (result.state === "ready") {
    if (result.active !== false || !opaque(result.childId) || !opaque(result.operationId)) throw Error("FORK_CHILD_INVALID");
    return { state: "ready", operationId: result.operationId, childId: result.childId, active: false };
  }
  if (result.state !== "reserved" || !record(result.reservation) ||
      !record(result.reservation.recipient)) return { state: "pending" };
  let r: ForkReservation;
  try { r = structuredClone(result.reservation); } catch { throw Error("FORK_RESERVATION_INVALID"); }
  if (!sameScope(r.recipient, recipient) || r.releaseId !== original.releaseId ||
      r.manifestSha256 !== original.manifestSha256) return refused("changed_request");
  if (!opaque(r.operationId) || !opaque(r.fence)) throw Error("FORK_RESERVATION_INVALID");
  try {
    if (!validObjects(r.objects)) return checkedReply(await port.refuseInvalid(r), r);
    Object.freeze(r.recipient);
    for (const item of r.objects) Object.freeze(item);
    Object.freeze(r.objects);
    Object.freeze(r);
    for (const selected of r.objects) {
      const loaded = await port.readSelected(r, selected);
      if (!loaded || typeof loaded !== "object") return pending(r);
      if (loaded.state === "refused") return refused("not_authorized");
      if (loaded.state !== "available") return pending(r);
      // Snapshot before async hashing so a mutable object cannot change the
      // verified bytes between verification and stage.
      const copy = snapshotBytes(loaded.bytes, selected.bytes, selected.bytes);
      if (!copy) return checkedReply(await port.refuseInvalid(r), r);
      if (await sha256(copy) !== selected.sha256) return checkedReply(await port.refuseInvalid(r), r);
      const stage = await port.stageSelected(r, selected, copy);
      if (stage === "refused") return refused("not_authorized");
      if (stage === "pending") return pending(r);
      if (stage !== "staged") throw Error("FORK_STAGE_UNKNOWN");
    }
    return checkedReply(await port.commitInactive(r), r);
  } catch {
    // No second allocation, private identifiers or terminal guess. The caller
    // retries the original request through the authenticated reservation boundary.
    return { state: "pending" };
  }
}

// Structural compatibility boundary for the independently qualified Rings SDK.
// The currently installed dev.5 archive does not expose these functions.
type ReleaseHeader = Readonly<{
  schemaVersion: 'backrooms.knowledge.release-selection.v1';
  authority: 'context_only';
  releaseId: string;
  recipient: ForkScope;
  childState: 'inactive';
  issuedAt: string;
  expiresAt: string;
  selection: readonly { selectionId: string }[];
}>;
export interface QualifiedReleaseCodec {
  decodeCanonicalKnowledgeReleaseSelection(input: string): ReleaseHeader;
  verifyReleasedObjectBytes(input: unknown, selectionId: string, openings: unknown, bytes: Uint8Array, now: string): Promise<{
    selectionId: string;
    sha256: string;
    sizeBytes: number;
    bytes: Uint8Array;
  }>;
}
type Original = ReservationResult | { state: 'absent' };
type Current = { state: 'current'; fence: string } | { state: 'pending' } | { state: 'refused' };
type RetainedObjectRead = { state: 'available'; bytes: Uint8Array; openings: unknown } | { state: 'pending' } | { state: 'refused' };

/**
 * Native authority only. All arguments are recipient-local and authenticated.
 * readOriginal verifies current disclosure before returning any retained reply.
 * readManifest/readObject resolve RETAINED release bytes, not the mutable parent.
 * authorize binds signature, native rights and every selected dependency to a
 * current fence. reserveVerified atomically compares that fence, exact request,
 * manifest and pins against the canonical retained release; it checks the original
 * again under the same transaction and allocates at most one fresh inactive child.
 * No allocation or staging is permitted before that transaction. Other port
 * operations keep the existing per-effect authorization and fence requirements.
 */
export interface VerifiedForkHost extends Omit<KnowledgeForkPort, 'reserveOrRead'> {
  readOriginal(scope: ForkScope, request: ForkRequest): Promise<Original>;
  readManifest(scope: ForkScope, request: ForkRequest): Promise<
    { state: 'available'; canonical: string } | { state: 'pending' } | { state: 'refused' }
  >;
  authorize(scope: ForkScope, request: ForkRequest, canonical: string): Promise<Current>;
  readObject(scope: ForkScope, request: ForkRequest, selectionId: string, fence: string): Promise<RetainedObjectRead>;
  reserveVerified(scope: ForkScope, request: ForkRequest, canonical: string, fence: string, objects: readonly ForkObject[]): Promise<ReservationResult>;
  now(): string;
}
const u64 = (x: unknown): x is string => typeof x === 'string' && /^(0|[1-9][0-9]{0,19})$/.test(x) && BigInt(x) <= 18446744073709551615n;
const admissionPending = Object.freeze({ state: 'pending' } as const);
const denied = Object.freeze({ state: 'refused', reason: 'not_authorized' } as const);
const invalid = Object.freeze({ state: 'refused', reason: 'invalid_selection' } as const);
function inWindow(release: ReleaseHeader, now: string): boolean {
  return u64(now) && u64(release.issuedAt) && u64(release.expiresAt) &&
    BigInt(release.issuedAt) <= BigInt(now) && BigInt(now) < BigInt(release.expiresAt);
}
function sameObjects(a: readonly ForkObject[], b: readonly ForkObject[]): boolean {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (!Object.hasOwn(a, i) || !Object.hasOwn(b, i)) return false;
    const x = a[i], y = b[i];
    if (!x || typeof x !== 'object' || Array.isArray(x) || !y || typeof y !== 'object' || Array.isArray(y)) return false;
    if (x.selectionId !== y.selectionId || x.sha256 !== y.sha256 || x.bytes !== y.bytes) return false;
  }
  return true;
}

/** Bridge exact public selection verification into the existing fork coordinator.
 * Historical originals are recovered first through current native disclosure
 * authority; a new reservation requires every selected object and current rights.
 * The SDK and host are trusted, pinned dependencies, not client-supplied options.
 */
export function verifiedKnowledgeForkPort(codec: QualifiedReleaseCodec, host: VerifiedForkHost): KnowledgeForkPort {
  return {
    async reserveOrRead(scope, request) {
      const recipient = snapshotForkScope(scope);
      const original = snapshotForkRequest(request);
      if (!recipient || !original) return invalid;
      // The host must authenticate retained disclosure before replay; an expired
      // release can have an authorized historical receipt without a new admission.
      const old = await host.readOriginal(recipient, original);
      if (!record(old)) return admissionPending;
      if (old.state !== 'absent') return old;
      const loaded = await host.readManifest(recipient, original);
      if (!record(loaded)) return admissionPending;
      switch (loaded.state) {
        case 'available': break;
        case 'refused': return denied;
        default: return admissionPending;
      }
      const canonical = loaded.canonical;
      if (typeof canonical !== 'string' || canonical.length > 65536) return invalid;
      const wire = new TextEncoder().encode(canonical);
      if (wire.length > 65536 || await sha256(wire) !== original.manifestSha256) return invalid;
      let release: ReleaseHeader;
      try { release = codec.decodeCanonicalKnowledgeReleaseSelection(canonical); }
      catch { return invalid; }
      if (!record(release) || release.schemaVersion !== 'backrooms.knowledge.release-selection.v1' || release.authority !== 'context_only' || release.childState !== 'inactive' || release.releaseId !== original.releaseId || !sameScope(release.recipient, recipient) || !inWindow(release, host.now()) || !Array.isArray(release.selection) || release.selection.length < 1 || release.selection.length > 128) return invalid;
      const ids: string[] = [];
      for (let i = 0; i < release.selection.length; i++) {
        if (!Object.hasOwn(release.selection, i)) return invalid;
        const item = release.selection[i];
        if (!item || typeof item !== 'object' || Array.isArray(item) || !opaque(item.selectionId)) return invalid;
        if (i > 0 && !(ids[i - 1]! < item.selectionId)) return invalid;
        ids.push(item.selectionId);
      }
      const first = await host.authorize(recipient, original, canonical);
      if (!record(first)) return admissionPending;
      switch (first.state) {
        case 'current': break;
        case 'refused': return denied;
        default: return admissionPending;
      }
      if (!opaque(first.fence)) return invalid;
      const fence = first.fence;
      const objects: ForkObject[] = [];
      let total = 0;
      for (const selectionId of ids) {
        const object = await host.readObject(recipient, original, selectionId, fence);
        if (!record(object)) return admissionPending;
        switch (object.state) {
          case 'available': break;
          case 'refused': return denied;
          default: return admissionPending;
        }
        const maxAllowed = Math.min(MAX_FORK_OBJECT_BYTES, MAX_FORK_TOTAL_BYTES - total);
        const bytes = snapshotBytes(object.bytes, 0, maxAllowed);
        if (!bytes) return invalid;
        const size = bytes.length;
        const now = host.now();
        if (!inWindow(release, now)) return denied;
        try {
          // Re-decode the immutable canonical input for each verification; do not
          // retain a mutable decoder object across asynchronous host operations.
          const verified = await codec.verifyReleasedObjectBytes(codec.decodeCanonicalKnowledgeReleaseSelection(canonical), selectionId, object.openings, bytes, now);
          const verifiedHash = verified.sha256;
          const verifiedBytes = snapshotBytes(verified.bytes, size, size);
          if (verified.selectionId !== selectionId || verified.sizeBytes !== size || !hex(verifiedHash) || !verifiedBytes || await sha256(verifiedBytes) !== verifiedHash || await sha256(bytes) !== verifiedHash) return invalid;
          objects.push(Object.freeze({ selectionId, sha256: verifiedHash, bytes: size }));
          total += size;
        } catch { return invalid; }
      }
      const last = await host.authorize(recipient, original, canonical);
      if (!record(last)) return admissionPending;
      switch (last.state) {
        case 'current': break;
        case 'refused': return denied;
        default: return admissionPending;
      }
      if (last.fence !== fence || !inWindow(release, host.now())) return admissionPending;
      const result = await host.reserveVerified(recipient, original, canonical, fence, Object.freeze(objects));
      // A newly returned reservation cannot silently replace verified pins.
      // The native transaction is responsible for preventing the bad allocation;
      // this guard refuses to stage any bytes on a mismatched returned reservation.
      if (!record(result)) return admissionPending;
      if (result.state === 'reserved') {
        const { reservation } = result;
        if (!record(reservation) || !sameScope(reservation.recipient, recipient) ||
            reservation.releaseId !== original.releaseId || reservation.manifestSha256 !== original.manifestSha256 ||
            !sameObjects(reservation.objects, objects)) return admissionPending;
      }
      return result;
    },
    readSelected: (r, o) => host.readSelected(r, o),
    stageSelected: (r, o, bytes) => host.stageSelected(r, o, bytes),
    commitInactive: r => host.commitInactive(r),
    refuseInvalid: r => host.refuseInvalid(r),
  };
}
