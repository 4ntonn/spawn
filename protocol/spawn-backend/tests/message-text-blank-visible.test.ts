import { describe, expect, it } from "vitest";
import { chat, message } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0007"];

describe("retained message text", () => {
  it("reads native trim-only user and assistant prose without rewriting bytes", () => {
    for (const role of ["user", "assistant"] as const) {
      for (const text of ["\u200b", "\u2800", "\u0007", "Cafe\u0301", "می\u200cروم"]) {
        expect(message.parse({ message_id: "msg-1", role, text }).text).toBe(text);
      }
    }
  });
  it("keeps the containing chat readable", () => {
    const parsed = chat.parse({ chat_id: "chat-1", agent_id: "agent-1",
      messages: [{ message_id: "msg-1", role: "assistant", text: "\u2800" }] });
    expect(parsed.messages[0]!.text).toBe("\u2800");
  });
});
