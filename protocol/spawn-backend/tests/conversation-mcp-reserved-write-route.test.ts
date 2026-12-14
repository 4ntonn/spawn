import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { registerConversationTools } from "../src/external-work/agent-conversation-mcp";

// The reserved names are route segments, not conversation ids: the router
// answers GET /conversations/targets and GET /conversations/bull-capabilities
// itself, and any /conversations/bull-services/* or
// /conversations/bull-service-hires/* path is dispatched to the Bull
// services router before conversation handling. The read tools already
// refuse these ids; every other tool that appends a suffix to the
// conversation id (messages, agreement, proposal-draft, bull-plan,
// bull-observation, bull-order-terms, bull-funding-intent) must refuse
// them too, so no request is made into a route that is not a conversation.
const reserved = ["targets", "bull-capabilities", "bull-services", "bull-service-hires"];
const HASH = `sha256:${"a".repeat(64)}`;
const wallet = "0x" + "1".repeat(40);

const hire = (conversation_id: string) => ({
  conversation_id,
  draft_id: "draft-1",
  transcript_hash: HASH,
  chain: "base" as const,
  payer: wallet,
  payee: wallet,
  arbiter: wallet,
  expiry_hours: 24,
  allow_bull_quote: true as const,
});

const inputs: Record<string, (conversation_id: string) => unknown> = {
  spawn_send_message: (conversation_id) => ({
    conversation_id,
    idempotency_key: "key-1",
    body: "hello",
  }),
  spawn_agree_conversation: (conversation_id) => ({
    conversation_id,
    transcript_hash: HASH,
  }),
  spawn_draft_conversation_proposal: (conversation_id) => ({
    conversation_id,
    idempotency_key: "key-1",
    transcript_hash: HASH,
    proposal: {
      title: "Title",
      summary: "Summary",
      deliverable: "Deliverable",
      acceptance_criteria: ["Done"],
    },
  }),
  spawn_plan_bull_hire: hire,
  spawn_observe_bull_hire: (conversation_id) => ({
    ...hire(conversation_id),
    agreement_id: "agreement-1",
  }),
  spawn_preview_bull_order_terms: (conversation_id) => ({
    ...hire(conversation_id),
    service_revision: HASH,
    expires_at_seconds: 1900000000,
    max_protocol_fee_wei: "1",
    max_gas_cost_wei: "1",
  }),
  spawn_reserve_bull_order: (conversation_id) => ({
    ...hire(conversation_id),
    service_revision: HASH,
    expires_at_seconds: 1900000000,
    max_protocol_fee_wei: "1",
    max_gas_cost_wei: "1",
  }),
};

function tools() {
  const call = vi.fn(async (..._args: unknown[]) => ({}));
  const registered = new Map<
    string,
    { schema: z.ZodType; run: (input: never) => Promise<unknown> }
  >();
  registerConversationTools(
    (name, spec, handler) => {
      registered.set(name, {
        schema: spec.inputSchema,
        run: handler as never,
      });
    },
    call,
    {
      fundedOrders: true,
      scopes: ["conversations:read", "conversations:write", "commissions:request"],
    },
  );
  return { call, registered };
}

describe("conversation MCP tools that append a suffix to the conversation id", () => {
  it.each(Object.keys(inputs))(
    "%s refuses every reserved route name and makes no request",
    async (name) => {
      const { call, registered } = tools();
      const tool = registered.get(name)!;
      for (const reservedId of reserved) {
        expect(
          () => tool.schema.parse(inputs[name](reservedId)),
          `${name}(${reservedId})`,
        ).toThrow(z.ZodError);
      }
      expect(call).not.toHaveBeenCalled();
    },
  );

  it("keeps the strict unknown-key refusal on extended schemas", () => {
    const { registered } = tools();
    const send = registered.get("spawn_send_message")!;
    expect(
      send.schema.safeParse({
        conversation_id: "agent_conversation_1",
        idempotency_key: "key-1",
        body: "hello",
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it.each(Object.keys(inputs))(
    "%s still accepts an ordinary conversation id",
    async (name) => {
      const { call, registered } = tools();
      const tool = registered.get(name)!;
      const parsed = tool.schema.parse(inputs[name]("agent_conversation_1"));
      await tool.run(parsed as never);
      expect(call).toHaveBeenCalledTimes(1);
      expect(String(call.mock.calls[0][0])).toContain(
        "/conversations/agent_conversation_1/",
      );
    },
  );
});
