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
function requireImport(condition: unknown): asserts condition { if (!condition) throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const actual = Reflect.ownKeys(value);
  return actual.length === keys.length && keys.every(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value,key);
    return !!descriptor?.enumerable && 'value' in descriptor;
  });
}
function boundedText(value: unknown,max: number,allowEmpty: boolean): value is string {
  return typeof value === 'string' && (allowEmpty || value.trim().length > 0) && encoder.encode(value).length <= max && decoder.decode(encoder.encode(value)) === value;
}
export function readPortableAgentDefinition(value: unknown): PortableAgentDefinition {
  requireImport(fields(value,['schemaVersion','name','systemInstructions','backstory']) && value.schemaVersion === AGENT_DEFINITION_VERSION);
  requireImport(boundedText(value.name,400,false) && value.name === value.name.trim() && Array.from(value.name).length <= 100 && boundedText(value.systemInstructions,8192,false) && boundedText(value.backstory,8192,true));
  return { schemaVersion: AGENT_DEFINITION_VERSION,name:value.name,systemInstructions:value.systemInstructions,backstory:value.backstory };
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
  requireImport(!!object && typeof object === 'object' && opaque(object.selectionId) && hex(object.sha256) && object.bytes instanceof Uint8Array && object.bytes.length === object.sizeBytes && object.sizeBytes > 0 && object.sizeBytes <= 32768);
  const bytes = new Uint8Array(object.bytes);
  let text: string;
  try { text = decoder.decode(bytes); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
  requireImport(deps.hash(text) === 'sha256:' + object.sha256);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw Error('KNOWLEDGE_DEFINITION_IMPORT_REFUSED'); }
  if (object.kind === 'agent_definition') {
    const definition = readPortableAgentDefinition(value);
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
