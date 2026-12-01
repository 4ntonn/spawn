import { OfflineWorkspace, OfflineWorker, SqliteWorkbenchStore, type WorkbenchAuthority, type ResearchObservation } from '../spawn-backend/src/core/offline-workbench.mjs';
import { CONVERSATION_VERSION, conversationPacket, type ConversationAuthority, type ConversationObservation, type WorkbenchStorage, type ConversationRequest } from '../spawn-backend/src/core/offline-conversation.mjs';
import type { Endpoint } from '../spawn-backend/src/core/research-exchange.mjs';

type Subject = Readonly<{localHandle: symbol}>;
const scope: Endpoint = {project_ref: 'test', room_ref: 'room'};
const subject: Subject = {localHandle: Symbol('local')};
const authority: WorkbenchAuthority<Subject> = {
  conversation: (action, caller, reference) => action === 'read' && caller === subject && reference.target.room_ref === scope.room_ref,
  research: (_action, caller, _packet) => caller === subject,
  researchObservation: (_action, caller, _reference) => caller === subject,
};
const workspace = new OfflineWorkspace<Subject>('test.sqlite', scope, authority);
const store: WorkbenchStorage = workspace.store;
const control = new SqliteWorkbenchStore('control.sqlite', {project_ref: 'local', room_ref: 'worker'});
const worker = new OfflineWorker(control, [{workspace, serviceSubject: subject}]);
const request: ConversationRequest = {version: CONVERSATION_VERSION, source: scope, target: {project_ref:'peer',room_ref:'peer-room'}, actor:'actor', thread:'thread', original_key:'one', grant:{ref:'grant',epoch:1}, expires_at_ms:10000,text:'test',reply_to:null};
const packet = conversationPacket(request);
const original = workspace.conversation.enqueue(request, subject);
const disposition: ConversationObservation = worker.reconcileConversation(scope, original.original_id, subject);
if (disposition.status === 'ORIGINAL_NO_EFFECT') disposition.fence.seal_id;
const researchRecovery: ResearchObservation = worker.reconcileResearch(scope, original.original_id, subject);
if (researchRecovery.status === 'APPLIED') researchRecovery.receipt.envelope_sha256;
const count: number = worker.snapshot().unresolved;
const now: number = store.atomic(() => store.now());
void [packet, count, now, researchRecovery];
// @ts-expect-error asynchronous authority is not a synchronous gate
const asyncGate: ConversationAuthority<Subject> = async () => true;
// @ts-expect-error a wire actor alias is not a host subject
workspace.conversation.enqueue(request, 'actor');
// @ts-expect-error an unknown outcome cannot retire capacity with a receipt
const falseReceipt: ConversationObservation = {status:'APPLIED',original_id:original.original_id,request_sha256:original.request_sha256};
// @ts-expect-error research v1 has no negative-seal observation
const invalidSeal: ResearchObservation = {status:'ORIGINAL_NO_EFFECT',delivery_id:original.original_id,envelope_sha256:original.request_sha256};
void [asyncGate,falseReceipt,invalidSeal];
