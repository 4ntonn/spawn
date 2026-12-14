/** Portable extraction of the existing private-room memory/journal ports.
 * The native host, not this package, owns identity, authorization, keys and commits.
 * The v1 AES-GCM record/AAD is retained. No storage or policy registry is added.
 */
export interface PrivateRoomSelector { owner_id: string; project_id: string; room_id: string }
export interface PrivateEpisodeSelector { room: PrivateRoomSelector; episode_id: string; native_work_id: string }
export interface Checkpoint { roomId: string; uniqueAddress: string; stateCommitment: string; revision: string }
export interface MemoryScope {
  room: PrivateRoomSelector;
  audience: { kind: 'shared' } | { kind: 'agent'; agent_id: string };
  checkpoint: Checkpoint;
  content_commitment: string;
}
export interface EncryptedMemoryRecord {
  version: 'spawn.encrypted-backroom-memory.v1';
  scope: MemoryScope;
  key_ref: string;
  algorithm: 'AES-GCM-256';
  iv_base64: string;
  ciphertext_sha256: string;
  ciphertext_bytes: number;
  object: { key: string; version: string; etag: string };
}
export interface PrivateBlobStore {
  put(key: string, ciphertext: Uint8Array): Promise<EncryptedMemoryRecord['object']>;
  get(object: EncryptedMemoryRecord['object']): Promise<{ bytes: Uint8Array; version: string; etag: string }>;
}
/** Trusted resolver rechecks authenticated actor, scope, current grant, epoch,
 * and (for reads) explicit historical access on EVERY call. Writes use the
 * current key, never a retained historical key. It must not hand keys to agents.
 */
export interface ScopedMemoryKeys {
  resolve(scope: MemoryScope, actorId: string, action: 'read' | 'write', retainedKeyRef?: string): Promise<{ key_ref: string; key: CryptoKey }>;
}
export interface CommittedMemoryCodec<T> {
  decodeAndVerify(bytes: Uint8Array, scope: MemoryScope): Promise<T>;
}
export interface PrivateSql {
  exec<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Iterable<T>;
}
export interface Retained<T> { value: T; version: number }
/** Existing journal method boundary, not a substitute store. Native composition
 * must bind current rights, exact predecessor, original and accepted memory in
 * its actual transaction. In particular, a ciphertext put is not acceptance.
 */
export interface PrivateRoomJournalPort<RoomRecord, EpisodeRecord> {
  room(selector: PrivateRoomSelector): Retained<RoomRecord> | undefined;
  retainRoom(value: RoomRecord): Retained<RoomRecord>;
  saveRoom(previous: Retained<RoomRecord>, value: RoomRecord): Retained<RoomRecord>;
  episode(selector: PrivateEpisodeSelector): Retained<EpisodeRecord> | undefined;
  retainEpisode(value: EpisodeRecord, assertCurrent: () => undefined): Retained<EpisodeRecord>;
  saveEpisode(previous: Retained<EpisodeRecord>, value: EpisodeRecord): Retained<EpisodeRecord>;
  accept(previous: Retained<EpisodeRecord>, memory: EncryptedMemoryRecord): Retained<EpisodeRecord>;
  conflict(previous: Retained<EpisodeRecord>): Retained<EpisodeRecord>;
}

function requireCondition(value: unknown, code: string): asserts value {
  if (!value) throw new Error(code);
}
const validDigest = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const isPlainObject = (x: unknown): x is Record<string, unknown> => {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const proto = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
};
const maxPlaintext = 131_072;
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')!.get!;
const typedArraySet = typedArrayPrototype.set as (this: Uint8Array, array: ArrayLike<number>) => void;
function snapshotBytes(value: unknown, min: number, max: number, code: string): Uint8Array<ArrayBuffer> {
  let out: Uint8Array<ArrayBuffer>;
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw TypeError();
    const length = typedArrayLength.call(value) as number;
    if (length < min || length > max) throw RangeError();
    out = new Uint8Array(new ArrayBuffer(length));
    typedArraySet.call(out, value as Uint8Array);
  } catch {
    throw new Error(code);
  }
  return out;
}
async function digest(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
  return Array.from(hash, byte => byte.toString(16).padStart(2, '0')).join('');
}
// Non-spacing and enclosing combining marks (Mn/Me) only modify a base
// character, so a key_ref or object version/etag of nothing but lone marks
// (e.g. U+0301, U+20D0) names no key and no object either. Refuse them at
// the fresh-write boundary only: these are opaque authenticated locators,
// and a retained v1 record written before this rule (key_ref bound into
// the AES-GCM AAD, version/etag compared exactly) must stay readable with
// its exact spelling, so reads keep the legacy strip set. A mark on a
// visible base stays accepted and stored unchanged either way. Spacing
// marks (Mc) are not stripped.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\p{Cf}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const BLANK_RENDERING_FRESH = /[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\p{White_Space}\p{Cc}\p{Cf}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
function visibleText(x: unknown, fresh: boolean): x is string {
  return typeof x === 'string' && x.replace(fresh ? BLANK_RENDERING_FRESH : BLANK_RENDERING, '').length > 0;
}
function validKeyRef(x: unknown, fresh: boolean): x is string {
  return visibleText(x, fresh) && x.length <= 512;
}
function validObjectLocator(x: unknown, expectedKey: string, fresh: boolean): x is EncryptedMemoryRecord['object'] {
  if (!isPlainObject(x)) return false;
  const own = Object.keys(x);
  return (
    own.length === 3 &&
    Object.hasOwn(x, 'key') &&
    Object.hasOwn(x, 'version') &&
    Object.hasOwn(x, 'etag') &&
    x.key === expectedKey &&
    visibleText(x.version, fresh) &&
    visibleText(x.etag, fresh)
  );
}
function requireAesKey(key: unknown, usage: 'encrypt' | 'decrypt'): asserts key is CryptoKey {
  requireCondition(
    key instanceof CryptoKey &&
      key.type === 'secret' &&
      key.algorithm?.name === 'AES-GCM' &&
      (key.algorithm as AesKeyAlgorithm).length === 256 &&
      key.extractable === false &&
      Array.isArray(key.usages) &&
      key.usages.includes(usage),
    'PRIVATE_ROOM_MEMORY_KEY_INVALID',
  );
}

/** Adapter extraction of EncryptedRoomMemory: inject the qualified Rings
 * canonicalJson encoder instead of depending on native service imports.
 * A fresh resolver check before/after asynchronous access is a fail-closed
 * observation, not an atomic guarantee across storage and authority hosts.
 * Revoked writes can leave orphan ciphertext; the native journal must not
 * commit it. A retained ciphertext is not a current retrieval grant.
 */
export class EncryptedRoomMemory<T> {
  private readonly blobs: PrivateBlobStore;
  private readonly keys: ScopedMemoryKeys;
  private readonly codec: CommittedMemoryCodec<T>;
  private readonly canonicalJson: (value: unknown) => string;
  constructor(blobs: PrivateBlobStore, keys: ScopedMemoryKeys, codec: CommittedMemoryCodec<T>, canonicalJson: (value: unknown) => string) {
    this.blobs = blobs; this.keys = keys; this.codec = codec; this.canonicalJson = canonicalJson;
  }

  private async key(scope: MemoryScope, actorId: string, action: 'read' | 'write', retainedKeyRef?: string) {
    const resolved = await this.keys.resolve(structuredClone(scope), actorId, action, retainedKeyRef);
    requireCondition(!!resolved && typeof resolved === 'object' && validKeyRef(resolved.key_ref, action === 'write'),
      'PRIVATE_ROOM_MEMORY_KEY_INVALID');
    requireAesKey(resolved.key, action === 'write' ? 'encrypt' : 'decrypt');
    if (retainedKeyRef !== undefined) requireCondition(resolved.key_ref === retainedKeyRef, 'PRIVATE_ROOM_MEMORY_KEY_CHANGED');
    return resolved;
  }

  private async recheck(scope: MemoryScope, actorId: string, action: 'read' | 'write', ref: string) {
    const current = await this.key(scope, actorId, action, action === 'read' ? ref : undefined);
    requireCondition(current.key_ref === ref, 'PRIVATE_ROOM_MEMORY_KEY_CHANGED');
    return current;
  }

  private aad(scope: MemoryScope, key_ref: string): Uint8Array<ArrayBuffer> {
    return new TextEncoder().encode(this.canonicalJson({ version: 'spawn.encrypted-backroom-memory.v1', scope, key_ref }));
  }

  async write(actorId: string, input: MemoryScope, plaintext: Uint8Array): Promise<EncryptedMemoryRecord> {
    const bytes = snapshotBytes(plaintext, 1, maxPlaintext, 'PRIVATE_ROOM_MEMORY_SIZE_INVALID');
    let scope: MemoryScope;
    try { scope = structuredClone(input); } catch { throw new Error('PRIVATE_ROOM_MEMORY_SCOPE_CHANGED'); }
    const key = await this.key(scope, actorId, 'write');
    await this.codec.decodeAndVerify(new Uint8Array(bytes), structuredClone(scope));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = new Uint8Array(await crypto.subtle.encrypt({name:'AES-GCM', iv, additionalData:this.aad(scope,key.key_ref)},key.key,bytes));
    const ciphertext_sha256 = await digest(ciphertext);
    await this.recheck(scope,actorId,'write',key.key_ref);
    const stored = await this.blobs.put(`private-backrooms/${ciphertext_sha256}`,new Uint8Array(ciphertext));
    let object: EncryptedMemoryRecord['object'];
    try { object = structuredClone(stored); } catch { throw new Error('PRIVATE_ROOM_MEMORY_OBJECT_CHANGED'); }
    requireCondition(validObjectLocator(object, `private-backrooms/${ciphertext_sha256}`, true),
      'PRIVATE_ROOM_MEMORY_OBJECT_CHANGED');
    await this.recheck(scope,actorId,'write',key.key_ref);
    return {version:'spawn.encrypted-backroom-memory.v1',scope,key_ref:key.key_ref,algorithm:'AES-GCM-256',iv_base64:btoa(String.fromCharCode(...iv)),ciphertext_sha256,ciphertext_bytes:ciphertext.byteLength,object};
  }

  async read(actorId: string, input: MemoryScope, retained: EncryptedMemoryRecord): Promise<T> {
    let expected: MemoryScope, record: EncryptedMemoryRecord;
    try { expected = structuredClone(input); record = structuredClone(retained); } catch { throw new Error('PRIVATE_ROOM_MEMORY_SCOPE_CHANGED'); }
    requireCondition(
      isPlainObject(expected) &&
        isPlainObject(record) &&
        isPlainObject(record.scope) &&
        record.version === 'spawn.encrypted-backroom-memory.v1' &&
        record.algorithm === 'AES-GCM-256',
      'PRIVATE_ROOM_MEMORY_SCOPE_CHANGED',
    );
    let recordScopeCanonical: string, expectedScopeCanonical: string;
    try {
      recordScopeCanonical = this.canonicalJson(record.scope);
      expectedScopeCanonical = this.canonicalJson(expected);
    } catch {
      throw new Error('PRIVATE_ROOM_MEMORY_SCOPE_CHANGED');
    }
    requireCondition(recordScopeCanonical === expectedScopeCanonical, 'PRIVATE_ROOM_MEMORY_SCOPE_CHANGED');
    requireCondition(validKeyRef(record.key_ref, false), 'PRIVATE_ROOM_MEMORY_KEY_INVALID');
    requireCondition(validDigest(record.ciphertext_sha256) && Number.isSafeInteger(record.ciphertext_bytes) && record.ciphertext_bytes >= 17 && record.ciphertext_bytes <= maxPlaintext+16 && validObjectLocator(record.object, `private-backrooms/${record.ciphertext_sha256}`, false),
      'PRIVATE_ROOM_MEMORY_OBJECT_CHANGED');
    await this.key(expected, actorId, 'read', record.key_ref);
    const object = await this.blobs.get(structuredClone(record.object));
    requireCondition(!!object && typeof object === 'object', 'PRIVATE_ROOM_MEMORY_OBJECT_CHANGED');
    const bytes = snapshotBytes(object.bytes, record.ciphertext_bytes, record.ciphertext_bytes, 'PRIVATE_ROOM_MEMORY_OBJECT_CHANGED');
    requireCondition(object.version === record.object.version && object.etag === record.object.etag && await digest(bytes) === record.ciphertext_sha256, 'PRIVATE_ROOM_MEMORY_OBJECT_CHANGED');
    const key = await this.recheck(expected,actorId,'read',record.key_ref);
    requireCondition(typeof record.iv_base64 === 'string' && /^[A-Za-z0-9+/]{16}$/.test(record.iv_base64), 'PRIVATE_ROOM_MEMORY_IV_INVALID');
    const iv = Uint8Array.from(atob(record.iv_base64), char => char.charCodeAt(0));
    requireCondition(iv.byteLength === 12, 'PRIVATE_ROOM_MEMORY_IV_INVALID');
    let plaintext: Uint8Array;
    try {
      plaintext = new Uint8Array(await crypto.subtle.decrypt({name:'AES-GCM',iv,additionalData:this.aad(expected,record.key_ref)},key.key,bytes));
    } catch { throw Error('PRIVATE_ROOM_MEMORY_AUTHENTICATION_FAILED'); }
    const decoded = await this.codec.decodeAndVerify(plaintext,structuredClone(expected));
    await this.recheck(expected,actorId,'read',record.key_ref);
    return decoded;
  }
}
