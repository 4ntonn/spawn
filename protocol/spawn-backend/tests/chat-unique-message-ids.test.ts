import { describe, expect, it } from "vitest";
import { chat } from "../../src/api/schemas";

function makeMessage(messageId: string) {
  return {
    message_id: messageId,
    role: "user" as const,
    text: "hello",
    created_at: "2026-12-07T00:00:00.000Z",
  };
}

describe("chat.messages uniqueness", () => {
  it("accepts distinct message_ids in chat.messages", () => {
    const parsed = chat.safeParse({
      chat_id: "chat-1",
      agent_id: "agent-1",
      messages: [makeMessage("msg-1"), makeMessage("msg-2")],
    });
    expect(parsed.success).toBe(true);
  });

  it("rejects duplicate message_ids in chat.messages", () => {
    const parsed = chat.safeParse({
      chat_id: "chat-1",
      agent_id: "agent-1",
      messages: [makeMessage("msg-1"), makeMessage("msg-1")],
    });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["messages"],
            message: "Duplicate message_id in chat.messages",
          }),
        ]),
      );
    }
  });
});
