import { z } from "zod";
import { bullHireObservationInput } from "./bull-hiring-evidence";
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

export function registerConversationTools<Result>(
  register: ConversationToolRegistrar<Result>,
  call: (path: string, method?: string, body?: unknown) => Promise<Result>,
) {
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
      inputSchema: bullHireInput,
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
      inputSchema: bullHireObservationInput,
      annotations: { ...read, openWorldHint: true },
    },
    (input) =>
      call(
        "/conversations/" + input.conversation_id + "/bull-observation",
        "POST",
        input,
      ),
  );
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
      inputSchema: conversationMessageSchema,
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
      inputSchema: z.object({ conversation_id: idSchema }).strict(),
      annotations: read,
    },
    ({ conversation_id }) => call("/conversations/" + conversation_id),
  );
  register(
    "spawn_agree_conversation",
    {
      description:
        "Record this installation's agreement to the current transcript hash. A later message makes the agreement stale. Does not approve funding or publish.",
      inputSchema: conversationAgreeSchema,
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
      inputSchema: conversationDraftSchema,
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
