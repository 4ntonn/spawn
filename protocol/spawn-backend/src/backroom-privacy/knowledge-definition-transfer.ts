/** Reusable subset of the native release-source and definition-materialization
 * boundaries. The existing workflow library and strict Creator parser remain
 * authoritative. This module has no storage, admission or execution effects. */
export const AGENT_DEFINITION_VERSION = 'backrooms.agent-definition.v1' as const;
export type PortableAgentDefinition = Readonly<{ schemaVersion: typeof AGENT_DEFINITION_VERSION; name: string; systemInstructions: string; backstory: string }>;
// Structural dependency only; the host supplies the existing full Creator schema.
type TransferableCreator = {
  preset_id: string | null; sources: readonly unknown[];
  nodes: readonly ({ kind: 'generate_video'; role_id: string | null; recipe_id: string | null; reference_artifact_id: string | null; input_mode?: string } | { kind: 'render_clip'; source: {kind: string} })[];
};
export type WorkflowSelection = Readonly<{ room: Readonly<{owner_id:string;project_id:string;room_id:string}>; libraryId:string; definitionHash:string }>;
export type RetainedDefinition = Readonly<{ selectionId: string; kind: 'workflow' | 'agent_definition'; sha256: string; sizeBytes: number; bytes: Uint8Array }>;
export interface DefinitionCodec<T extends TransferableCreator> {
  canonical(value: unknown): string;
  hash(value: string): string;
  parseCreatorDefinition(value: unknown): T;
  noSecrets(text: string): boolean;
}
/** Host must resolve the existing ContentWorkflowRecords for the authenticated
 * owner/project; validate completed immutable run, manual review, selected source
 * rights, acceptance and release scope. A client ID or rating is not authority. */
export interface WorkflowSourceReaders<T extends TransferableCreator> {
  workflowsForRoom(room: WorkflowSelection['room']): {get(roomId:string, libraryId:string): {record_version:number;room_id:string;workflow_id:string;definition_hash:string;definition:T}};
  assertReleaseCurrent(selection: WorkflowSelection): Promise<void>;
}
const opaque = (x: unknown): x is string => typeof x === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(x);
const hex = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, 'length')!.get!;
const typedArraySet = typedArrayPrototype.set as (this: Uint8Array, array: ArrayLike<number>) => void;
function requireImport(condition: unknown): asserts condition { if (!condition) throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
function snapshotBytes(value: unknown, expectedLength: number): Uint8Array {
  let out: Uint8Array;
  try {
    if (typedArrayTag.call(value) !== 'Uint8Array') throw TypeError();
    const length = typedArrayLength.call(value) as number;
    if (length !== expectedLength) throw RangeError();
    out = new Uint8Array(length);
    typedArraySet.call(out, value as Uint8Array);
  } catch {
    throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED');
  }
  return out;
}
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value,key);
    return !!descriptor?.enumerable && 'value' in descriptor;
  });
}
// Chars that render as nothing but are not whitespace, so trim() does not
// strip them (Default_Ignorable_Code_Point, U+2800 Braille blank,
// \p{White_Space} for U+0085, \p{Cc} C0/C1 controls, and \p{Cf} format
// controls including U+FFF9-U+FFFB and U+13430-U+1343F): required text
// made only of them is empty.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\u2800\p{White_Space}\p{Cc}\p{Cf}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
function boundedText(value: unknown,max: number,allowEmpty: boolean): value is string {
  return typeof value === 'string' && (allowEmpty || value.replace(BLANK_RENDERING, '').trim().length > 0) && encoder.encode(value).length <= max && decoder.decode(encoder.encode(value)) === value;
}
function parsePortableAgentDefinition(value: unknown, fresh: boolean): PortableAgentDefinition {
  requireImport(fields(value,['schemaVersion','name','systemInstructions','backstory']) && value.schemaVersion === AGENT_DEFINITION_VERSION);
  requireImport(boundedText(value.name,400,false) && value.name === value.name.trim() && Array.from(value.name).length <= 100 && boundedText(value.systemInstructions,8192,false) && boundedText(value.backstory,8192,true));
  if (fresh) requireImport([value.name, value.systemInstructions].every(text =>
    text.replace(BLANK_RENDERING, '').replace(/[\p{Mn}\p{Me}]/gu, '').length > 0));
  return { schemaVersion: AGENT_DEFINITION_VERSION,name:value.name,systemInstructions:value.systemInstructions,backstory:value.backstory };
}
/** Fresh portable input; retained decoding below preserves old signed bytes. */
export function readPortableAgentDefinition(value: unknown): PortableAgentDefinition {
  return parsePortableAgentDefinition(value, true);
}
function cleanText(value: unknown, check: (text:string)=>boolean): boolean {
  if (typeof value === 'string') return check(value);
  if (Array.isArray(value)) return value.every(v=>cleanText(v,check));
  if (value && typeof value === 'object') return Object.entries(value).every(([k,v])=>check(k) && cleanText(v,check));
  return true;
}
function checkWorkflow(definition: TransferableCreator): void {
  // Same restricted Creator subset as native import: never rewrite donor refs.
  requireImport(!!definition && typeof definition === 'object' && definition.preset_id === null && Array.isArray(definition.sources) && definition.sources.length === 0 && Array.isArray(definition.nodes) && definition.nodes.every(node=>!!node && typeof node === 'object' && (node.kind === 'generate_video' ? node.role_id === null && node.recipe_id === null && node.reference_artifact_id === null && (node.input_mode === undefined || node.input_mode === 'text') : node.kind === 'render_clip' && !!node.source && typeof node.source === 'object' && node.source.kind === 'node')));
}
function parseWorkflow<T extends TransferableCreator>(deps: DefinitionCodec<T>, value: unknown): T {
  try { return deps.parseCreatorDefinition(value); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
}
export function decodeRetainedDefinition<T extends TransferableCreator>(deps: DefinitionCodec<T>, object: RetainedDefinition): { kind:'workflow'; definition:T } | { kind:'agent_definition'; definition:PortableAgentDefinition } {
  requireImport(!!object && typeof object === 'object' && opaque(object.selectionId) && hex(object.sha256) && Number.isSafeInteger(object.sizeBytes) && object.sizeBytes > 0 && object.sizeBytes <= 32768);
  const bytes = snapshotBytes(object.bytes, object.sizeBytes);
  let text: string;
  try { text = decoder.decode(bytes); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
  requireImport(deps.hash(text) === 'sha256:' + object.sha256);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
  if (object.kind === 'agent_definition') {
    const definition = parsePortableAgentDefinition(value, false);
    requireImport(deps.canonical(definition) === text && cleanText(definition,deps.noSecrets));
    return {kind:'agent_definition',definition};
  }
  requireImport(object.kind === 'workflow');
  const definition = parseWorkflow(deps, value);
  checkWorkflow(definition);
  requireImport(deps.canonical(definition) === text && cleanText(definition,deps.noSecrets));
  return {kind:'workflow',definition};
}
/** Exact selection capture; not release authority. Native commit must verify
 * current rights again and retain these exact bytes. Only definition bytes
 * leave, never the library entry or its run, review, output or payer metadata. */
export async function captureWorkflowDefinition<T extends TransferableCreator>(readers: WorkflowSourceReaders<T>, deps: DefinitionCodec<T>, input: WorkflowSelection): Promise<{mediaType:'application/json';bytes:Uint8Array;sha256:string}> {
  let s: WorkflowSelection;
  try { s = structuredClone(input); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
  requireImport(!!s && typeof s === 'object' && !!s.room && typeof s.room === 'object' && opaque(s.room.owner_id) && opaque(s.room.project_id) && opaque(s.room.room_id) && opaque(s.libraryId) && /^sha256:[a-f0-9]{64}$/.test(s.definitionHash));
  await readers.assertReleaseCurrent(structuredClone(s));
  const load = () => {
    const entry = readers.workflowsForRoom(structuredClone(s.room)).get(s.room.room_id,s.libraryId);
    requireImport(!!entry && typeof entry === 'object' && entry.record_version === 1 && entry.room_id === s.room.room_id && entry.workflow_id === s.libraryId && entry.definition_hash === s.definitionHash);
    const definition = parseWorkflow(deps, entry.definition);
    checkWorkflow(definition);
    requireImport(cleanText(definition,deps.noSecrets));
    const text = deps.canonical(definition);
    requireImport(text === deps.canonical(entry.definition));
    return text;
  };
  const original = load(), bytes = encoder.encode(original);
  requireImport(bytes.length > 0 && bytes.length <= 32768 && decoder.decode(bytes) === original && deps.hash(original) === s.definitionHash);
  await readers.assertReleaseCurrent(structuredClone(s));
  requireImport(load() === original);
  return {mediaType:'application/json',bytes,sha256:s.definitionHash.slice(7)};
}
