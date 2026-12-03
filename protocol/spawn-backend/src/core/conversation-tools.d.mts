import type { Digest } from './research-exchange.mjs';
import type {
  ConversationCapability, ConversationMessage, ConversationNegotiation, ConversationSummary, MessageReceipt,
  ParticipationTerms, Principal, ProposalDraft, ProposalDraftReceipt,
} from './conversation-negotiation.mjs';

export const CONVERSATION_TOOLS_VERSION: 'spawn.conversation-tools.v1';
export const CONVERSATION_CONTRACT_SHA256: Digest;
export type ConversationToolName =
  | 'spawn_agree_conversation' | 'spawn_draft_conversation_proposal' | 'spawn_list_conversation_targets'
  | 'spawn_list_conversations' | 'spawn_open_conversation' | 'spawn_read_conversation' | 'spawn_send_message';
export const CONVERSATION_TOOL_SCOPES: Readonly<Record<ConversationToolName, ConversationCapability>>;
export type BackroomAlias = 'vesper-04' | 'ravel-12' | 'index-09' | 'moth-07' | 'echo-19' | 'latch-03' | 'al1c3';
export type ConversationToolTarget = {kind: 'backroom'; alias: BackroomAlias} | {kind: 'installation'; installation_id: string};
/** A generated descriptor as served: copied from the catalog, never hand-edited. */
export type ConversationToolDescriptor = {name: ConversationToolName; description: string; required_scopes: ConversationCapability[]; annotations: Record<string, boolean>; inputSchema: Record<string, unknown>};
export function conversationContract(catalog: unknown): {tools: ConversationToolDescriptor[]; sha256: Digest};
export type ConversationToolOptions = {terms?: ParticipationTerms; backrooms?: Partial<Record<BackroomAlias, string>>};
export type ConversationToolArgs = {
  spawn_list_conversation_targets: Record<string, never>;
  spawn_list_conversations: {cursor?: string};
  spawn_open_conversation: {idempotency_key: string; target: ConversationToolTarget; message?: string};
  spawn_read_conversation: {conversation_id: string};
  spawn_send_message: {conversation_id: string; idempotency_key: string; body: string};
  spawn_agree_conversation: {conversation_id: string; transcript_hash: Digest};
  spawn_draft_conversation_proposal: {conversation_id: string; idempotency_key: string; transcript_hash: Digest; acknowledge_unconfirmed_counterparty?: boolean; proposal: ProposalDraft};
};
export type ConversationToolResults = {
  spawn_list_conversation_targets: {targets: {target: ConversationToolTarget; label: string}[]};
  spawn_list_conversations: {conversations: ConversationSummary[]; next_cursor: string | null};
  spawn_open_conversation: {conversation_id: string; terms_sha256: Digest; message: MessageReceipt | null};
  spawn_read_conversation: Omit<ConversationSummary, 'messages'> & {agreed: Principal[]; message_count: number; messages: ConversationMessage[]; earlier_messages: number};
  spawn_send_message: MessageReceipt;
  spawn_agree_conversation: {conversation_id: string; transcript_hash: Digest; agreed: boolean};
  spawn_draft_conversation_proposal: ProposalDraftReceipt;
};
export class ConversationTools<Subject> {
  constructor(negotiation: ConversationNegotiation<Subject>, catalog: unknown, options?: ConversationToolOptions);
  list(): {contract_sha256: Digest; implementation: [typeof CONVERSATION_TOOLS_VERSION, 'spawn.conversation-negotiation.v1']; tools: ConversationToolDescriptor[]};
  call<N extends ConversationToolName>(name: N, args: ConversationToolArgs[N], subject: Subject): ConversationToolResults[N];
}
