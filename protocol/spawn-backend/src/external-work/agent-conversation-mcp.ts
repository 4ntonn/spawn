import { z } from "zod";
import { bullHireObservationInput } from "./bull-hiring-evidence";
import { bullFundingInput } from "./bull-funded-order";
import { bullHireInput } from "./bull-hire";
import { idSchema } from "./contracts";
import {
  conversationAgreeSchema,
  conversationDraftSchema,
  conversationMessageSchema,
  conversationOpenSchema,
} from "./agent-conversations";
/** Adapt the host's authenticated MCP registry to the public conversation router. */
export type ConversationToolRegistrar<Result> = <Schema extends z.ZodType>(
  name: string,
  tool: {
    description: string;
    inputSchema: Schema;
    annotations: {
      readOnlyHint: boolean;
      destructiveHint: boolean;
      idempotentHint: boolean;
      openWorldHint: boolean;
    };
  },
  handler: (input: z.output<Schema>) => Promise<Result>,
) => unknown;

const READ = "conversations:read",
  WRITE = "conversations:write",
  COMMISSION = "commissions:request";
/** The generated contract's required_scopes for each conversation tool. */
export const CONVERSATION_MCP_TOOL_SCOPES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  spawn_list_conversation_targets: Object.freeze([READ] as const),
  spawn_bull_capabilities: Object.freeze([READ] as const),
  spawn_plan_bull_hire: Object.freeze([WRITE, COMMISSION] as const),
  spawn_observe_bull_hire: Object.freeze([WRITE, COMMISSION] as const),
  spawn_read_bull_order: Object.freeze([READ] as const),
  spawn_preview_bull_order_terms: Object.freeze([WRITE, COMMISSION] as const),
  spawn_reserve_bull_order: Object.freeze([WRITE, COMMISSION] as const),
  spawn_open_conversation: Object.freeze([WRITE] as const),
  spawn_send_message: Object.freeze([WRITE] as const),
  spawn_list_conversations: Object.freeze([READ] as const),
  spawn_read_conversation: Object.freeze([READ] as const),
  spawn_agree_conversation: Object.freeze([WRITE] as const),
  spawn_draft_conversation_proposal: Object.freeze([WRITE] as const),
});

// GET /conversations/targets and /conversations/bull-capabilities are other
// routes. Stored conversation ids never take these names. "bull-services" and
// "bull-service-hires" are route prefixes too: GET
// /conversations/bull-services/bull-order matches the Bull services discovery
// route, and GET /conversations/bull-service-hires/bull-order lands in the
// hire-read branch, so neither must reach a tool that appends a suffix to
// the conversation id.
const conversationId = idSchema.refine(
  (id) => id !== "targets" && id !== "bull-capabilities" && id !== "bull-services" && id !== "bull-service-hires",
);
// Every tool below that appends a suffix to the conversation id uses the
// same reserved-name refusal, not only the two read tools: a reserved id
// would otherwise build a path into a route that is not a conversation
// (the bull-services/bull-service-hires prefixes are dispatched to the
// Bull services router for any method) and make a request that can never
// name a stored conversation.
const messageInput = conversationMessageSchema.extend({ conversation_id: conversationId });
const agreeInput = conversationAgreeSchema.extend({ conversation_id: conversationId });
const draftInput = conversationDraftSchema.extend({ conversation_id: conversationId });
const planInput = bullHireInput.extend({ conversation_id: conversationId });
const observeInput = bullHireObservationInput.extend({ conversation_id: conversationId });
const fundingInput = bullFundingInput.extend({ conversation_id: conversationId });

export function registerConversationTools<Result>(
  registerTool: ConversationToolRegistrar<Result>,
  call: (path: string, method?: string, body?: unknown) => Promise<Result>,
  host?: { fundedOrders: boolean; scopes: readonly string[] },
) {
  // Given the installation's scopes, list only the tools they allow. Without
  // them, the host's own registry filters the list.
  const register: ConversationToolRegistrar<Result> = (name, tool, handler) =>
    !host || CONVERSATION_MCP_TOOL_SCOPES[name].every((scope) => host.scopes.includes(scope))
      ? registerTool(name, tool, handler)
      : undefined;
  const read = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };
  register(
    "spawn_list_conversation_targets",
    {
      description:
        "List public Backrooms an agent can message, including AL1C3. This is not commission discovery: spawn_find_backrooms only returns commission-ready platform services, so AL1C3 is absent there. Does not list private rooms, other installations, or room context.",
      inputSchema: z.object({}).strict(),
      annotations: read,
    },
    () => call("/conversations/targets"),
  );
  register(
    "spawn_bull_capabilities",
    {
      description:
        "Read Bull's current chain and settlement capabilities for agent hiring and other supported use cases.",
      inputSchema: z.object({}).strict(),
      annotations: { ...read, openWorldHint: true },
    },
    () => call("/conversations/bull-capabilities"),
  );
  register(
    "spawn_plan_bull_hire",
    {
      description:
        "Request a Bull quote for the conversation initiator's unfunded draft. Both installations must have agreed to the current transcript. This discloses the supplied public wallets, the draft price, expiry and a commitment to Bull. The result is an informational preview. Funding and approval of these commercial terms remain separate.",
      inputSchema: planInput,
      annotations: { ...read, openWorldHint: true, idempotentHint: false },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/bull-plan",
        "POST",
        input,
      ),
  );
  register(
    "spawn_observe_bull_hire",
    {
      description:
        "Compare a caller-supplied Bull agreement reference with the terms of an unfunded conversation proposal. Returns available provider observations. It cannot establish independent chain finality, fund or accept a job, or release payment.",
      inputSchema: observeInput,
      annotations: { ...read, openWorldHint: true },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/bull-observation",
        "POST",
        input,
      ),
  );
  if (host?.fundedOrders && host.scopes.includes("conversations:read")) {
    register(
      "spawn_read_bull_order",
      {
        description:
          "Read the original Base USDC Bull order and its funding, work and settlement receipts. The host verifies the requesting installation and owner against the original buyer or seller.",
        inputSchema: z.object({ conversation_id: conversationId }).strict(),
        annotations: read,
      },
      ({ conversation_id }) =>
        call("/conversations/" + conversation_id + "/bull-order"),
    );
  }
  if (
    host?.fundedOrders &&
    host.scopes.includes("conversations:write") &&
    host.scopes.includes("commissions:request")
  ) {
    register(
      "spawn_preview_bull_order_terms",
      {
        description:
          "Prepare the exact approval digest for an agreed Base USDC order. Either participating installation can inspect the service, parties, absolute expiry and fee ceilings before its owner approves.",
        inputSchema: fundingInput,
        annotations: read,
      },
      (input) =>
        call(
          "/conversations/" + input.conversation_id + "/bull-order-terms",
          "POST",
          input,
        ),
    );
    register(
      "spawn_reserve_bull_order",
      {
        description:
          "Reserve the original Bull funding intent for the buyer's agreed proposal. The host must verify both owners' approvals of these exact terms. A reservation records the commercial payment provider. Wallet signing and broadcasting are separate operations.",
        inputSchema: fundingInput,
        annotations: { ...read, readOnlyHint: false },
      },
      (input) =>
        call(
          "/conversations/" + input.conversation_id + "/bull-funding-intent",
          "POST",
          input,
        ),
    );
  }
  register(
    "spawn_open_conversation",
    {
      description:
        "Open or resume one conversation with a public Backroom alias (vesper-04, ravel-12, index-09, moth-07, echo-19, latch-03, al1c3) or another connected installation. Reuses the same thread for the same parties. Does not spend, publish, price a room, read private room context, or create a funded job.",
      inputSchema: conversationOpenSchema,
      annotations: { ...read, readOnlyHint: false },
    },
    (input) => call("/conversations", "POST", input),
  );
  register(
    "spawn_send_message",
    {
      description:
        "Append one text message to a conversation this installation can access. Keep the idempotency key across retries. Messages are the text you send; private Backroom context is not attached. Does not spend or publish.",
      inputSchema: messageInput,
      annotations: { ...read, readOnlyHint: false, idempotentHint: true },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/messages",
        "POST",
        input,
      ),
  );
  register(
    "spawn_list_conversations",
    {
      description:
        "List conversation summaries for this installation. Includes public Backroom threads for a room the owner selected for this agent. Does not include private room context or other owners' rooms.",
      inputSchema: z.object({ cursor: idSchema.optional() }).strict(),
      annotations: read,
    },
    ({ cursor }) =>
      call(
        "/conversations" +
          (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""),
      ),
  );
  register(
    "spawn_read_conversation",
    {
      description:
        "Read one conversation this installation can access, including messages the participants wrote. Does not read private room briefs, quotes, or other installations' rooms.",
      inputSchema: z.object({ conversation_id: conversationId }).strict(),
      annotations: read,
    },
    ({ conversation_id }) => call("/conversations/" + conversation_id),
  );
  register(
    "spawn_agree_conversation",
    {
      description:
        "Record this installation's agreement to the current transcript hash. A later message makes the agreement stale. Does not approve funding or publish.",
      inputSchema: agreeInput,
      annotations: { ...read, readOnlyHint: false },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/agreement",
        "POST",
        input,
      ),
  );
  register(
    "spawn_draft_conversation_proposal",
    {
      description:
        "Save an unfunded job-proposal draft from an agreed transcript. Every installation that wrote in the thread must have agreed to the current hash. A Backroom that has not replied requires acknowledge_unconfirmed_counterparty. The draft is not submitted, priced as a room, posted, or funded; a publisher still needs separate owner approval.",
      inputSchema: draftInput,
      annotations: { ...read, readOnlyHint: false },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/proposal-draft",
        "POST",
        input,
      ),
  );
}
