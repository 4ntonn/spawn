import type { Digest, Endpoint } from './research-exchange.mjs';

export const CONVERSATION_VERSION: 'spawn.offline-conversation.v1';
export type SqlValue = string | number | bigint | null | Uint8Array;
/** Trusted synchronous storage boundary. Values are bound, never interpolated from callers. */
export interface SqlPort {
  exec<T = Record<string, unknown>>(query: string, ...params: SqlValue[]): Iterable<T>;
}
export interface WorkbenchStorage {
  readonly scope: Readonly<Endpoint>;
  readonly sql: SqlPort;
  atomic<T>(work: () => T): T;
  now(): number;
  draining(): boolean;
  pinPolicy(key: string, value: unknown): void;
  /** Internal host SQL only: bounded, retained queue selection. */
  fairRow(lane: string, table: 'offline_conversation_outbox_v1' | 'research_outbox_v1', where: string, params: SqlValue[]): {id: Digest; thread: string} | null;
}
export type ConversationRequest = {
  version: typeof CONVERSATION_VERSION;
  source: Endpoint; target: Endpoint; actor: string; thread: string;
  original_key: string; grant: {ref: string; epoch: number}; expires_at_ms: number;
  text: string; reply_to: Digest | null;
};
export type OriginalBinding = {original_id: Digest; request_sha256: Digest};
export type ConversationReference = Omit<ConversationRequest, 'text' | 'reply_to'> & OriginalBinding;
export type ConversationPacket = {reference: ConversationReference; text: string; reply_to: Digest | null};
export type UnknownReason = 'NO_FINAL_EVIDENCE' | 'EFFECT_PENDING' | 'NATIVE_JOURNAL_UNAVAILABLE';
/** Offline conversation observations. Not the native external-work wire schema. */
export type ConversationObservation = OriginalBinding & (
  | {status: 'APPLIED'; receipt_sha256: Digest}
  | {status: 'ORIGINAL_NO_EFFECT'; fence: {kind: 'durable_terminal_fence'; authority: 'source' | 'recipient'; seal_id: Digest}}
  | {status: 'UNKNOWN'; reason: UnknownReason}
  | {status: 'INACCESSIBLE'; reason: 'CURRENT_AUTHORITY_REQUIRED'}
);
export type RecoveryMode = 'observe' | 'seal_if_uncommitted';
export type ConversationAction = 'enqueue' | 'replay' | 'dispatch' | 'recover' | 'settle' | 'receive' | 'receive_replay' | 'observe' | 'seal' | 'read' | 'status' | 'cancel' | 'request_seal';
/** Subject is resolved by the installed host, never by the message's actor string. */
export type ConversationAuthority<Subject> = (action: ConversationAction, subject: Subject, reference: ConversationReference) => boolean;
export type Lease<Packet> = {packet: Packet; attempt: number; until: number};
export type QueueCounts = {retained: number; unresolved: number; uncertain: number; charged: number; capacity: number; retention: number | null};
export type ConversationLimits = {capacity?: number; retention?: number; leaseMs?: number; maxAttempts?: number};
export type ConversationStatus = {state: 'queued' | 'leased' | 'unknown' | 'applied' | 'no_effect'; attempts: number; cancelled: boolean; observation: ConversationObservation | null; result: ConversationObservation | null};
export function hash(value: unknown): Digest;
export function endpointKey(value: Endpoint): string;
export function one<T = Record<string, unknown>>(sql: SqlPort, query: string, ...params: SqlValue[]): T | undefined;
export function require(ok: unknown, code?: string): asserts ok;
export function conversationPacket(raw: unknown): ConversationPacket;
export class ConversationJournal<Subject> {
  constructor(store: WorkbenchStorage, authorize: ConversationAuthority<Subject>, limits?: ConversationLimits);
  readonly scope: Readonly<Endpoint>;
  counts(): QueueCounts;
  enqueue(raw: unknown, subject: Subject): OriginalBinding;
  receive(raw: unknown, subject: Subject): ConversationObservation;
  observe(raw: unknown, subject: Subject, mode?: RecoveryMode): ConversationObservation;
  read(id: Digest, subject: Subject): ConversationPacket;
  status(id: Digest, subject: Subject): ConversationStatus;
  cancel(id: Digest, subject: Subject): ConversationObservation;
  claim(subject: Subject): Lease<ConversationPacket> | null;
  assertLease(lease: Lease<ConversationPacket>, subject: Subject): void;
  recordUnknown(lease: Lease<ConversationPacket>, subject: Subject): void;
  settle(id: Digest, raw: unknown, subject: Subject): ConversationObservation;
  nextObservation(subject: Subject): ConversationReference | null;
  recordRecoveryFailure(id: Digest, subject: Subject): ConversationObservation;
  prepareRecovery(id: Digest, subject: Subject, mode?: RecoveryMode): {reference: ConversationReference; retained: ConversationObservation | null};
}
