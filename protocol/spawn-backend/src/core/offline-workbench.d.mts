import type { Digest, Endpoint } from './research-exchange.mjs';
import type { ResearchDeliveryPacket, ResearchDeliveryReceipt, ResearchTransportAuthority, ResearchThreadTransport } from './research-thread-transport.mjs';
import type { ConversationAuthority, ConversationJournal, ConversationLimits, ConversationObservation, Lease, QueueCounts, RecoveryMode, SqlPort, SqlValue, WorkbenchStorage } from './offline-conversation.mjs';

export type ResearchReference = ResearchDeliveryReceipt & {coordinator: Endpoint; target: Endpoint};
export type ResearchObservation = ResearchDeliveryReceipt & (
  | {status: 'APPLIED'; receipt: ResearchDeliveryReceipt}
  | {status: 'UNKNOWN'; reason: 'NO_FINAL_EVIDENCE' | 'EFFECT_PENDING' | 'NATIVE_JOURNAL_UNAVAILABLE'}
  | {status: 'INACCESSIBLE'; reason: 'CURRENT_AUTHORITY_REQUIRED'}
);
/** Existing research v1 lacks an authoritative negative seal. Never invent one. */
export type ResearchObservationAuthority<Subject> = (action: 'request' | 'observe', subject: Subject, reference: ResearchReference) => boolean;
export interface WorkbenchAuthority<Subject> {
  conversation: ConversationAuthority<Subject>;
  research: ResearchTransportAuthority<Subject>;
  researchObservation: ResearchObservationAuthority<Subject>;
}
export class SqliteWorkbenchStore implements WorkbenchStorage {
  constructor(path: string, scope: Endpoint, now?: () => number);
  readonly scope: Readonly<Endpoint>;
  readonly sql: SqlPort;
  atomic<T>(work: () => T): T;
  now(): number;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string): void;
  pinPolicy(key: string, value: unknown): void;
  draining(): boolean;
  setDraining(value: boolean): void;
  fairRow(lane: string, table: 'offline_conversation_outbox_v1' | 'research_outbox_v1', where: string, params: SqlValue[]): {id: Digest; thread: string} | null;
  close(): void;
}
export class ResearchWorkbenchQueue<Subject> {
  constructor(store: WorkbenchStorage, authority: ResearchTransportAuthority<Subject>, authorizeObservation: ResearchObservationAuthority<Subject>);
  readonly transport: ResearchThreadTransport<Subject>;
  readonly scope: Readonly<Endpoint>;
  claim(subject: Subject): Lease<ResearchDeliveryPacket> | null;
  assertLease(lease: Lease<ResearchDeliveryPacket>, subject: Subject): void;
  counts(): QueueCounts;
  nextObservation(subject: Subject): ResearchReference | null;
  observe(raw: unknown, subject: Subject): ResearchObservation;
  settle(raw: unknown, observation: unknown, subject: Subject): ResearchObservation['status'];
  recordRecoveryFailure(raw: unknown, subject: Subject): void;
  prepareRecovery(id: Digest, subject: Subject, serviceSubject: Subject): {reference: ResearchReference; retained: ResearchObservation | null};
  observation(id: Digest, subject: Subject): ResearchObservation | null;
}
export class OfflineWorkspace<Subject> {
  constructor(path: string, scope: Endpoint, authority: WorkbenchAuthority<Subject>, options?: {now?: () => number; conversation?: ConversationLimits});
  readonly store: SqliteWorkbenchStore;
  readonly conversation: ConversationJournal<Subject>;
  readonly research: ResearchWorkbenchQueue<Subject>;
  close(): void;
}
export type WorkbenchPeer<Subject> = {workspace: OfflineWorkspace<Subject>; serviceSubject: Subject};
export type WorkerSnapshot = {draining: boolean; drained: boolean; unresolved: number; endpoints: {scope: Readonly<Endpoint>; conversation: QueueCounts; research: QueueCounts}[]};
export type WorkerTick = WorkerSnapshot & {visits: number; outcomes: Record<'idle' | 'APPLIED' | 'ORIGINAL_NO_EFFECT' | 'UNKNOWN' | 'INACCESSIBLE' | 'denied', number>};
export class OfflineWorker<Subject> {
  constructor(control: SqliteWorkbenchStore, peers: WorkbenchPeer<Subject>[], options?: {maxVisits?: number});
  tick(visits?: number): WorkerTick;
  snapshot(): WorkerSnapshot;
  drain(visits?: number): WorkerTick;
  resume(): void;
  reconcileConversation(source: Endpoint, id: Digest, subject: Subject, mode?: RecoveryMode, sealSubject?: Subject): ConversationObservation;
  reconcileResearch(source: Endpoint, id: Digest, subject: Subject): ResearchObservation;
}
