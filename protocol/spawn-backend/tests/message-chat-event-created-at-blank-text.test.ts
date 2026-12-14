import { describe, expect, it } from "vitest";
import { chat, event, message } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];

function makeMessage(overrides: Record<string, unknown> = {}) {
  return {
    message_id: "message-1",
    role: "user",
    text: "hello",
    ...overrides,
  };
}

function makeChat(overrides: Record<string, unknown> = {}) {
  return {
    chat_id: "chat-1",
    agent_id: "agent-1",
    messages: [makeMessage()],
    ...overrides,
  };
}

function makeEvent(overrides: Record<string, unknown> = {}) {
  return {
    event_id: "event-1",
    sequence: 1,
    type: "run.started",
    data: {},
    ...overrides,
  };
}

describe("blank-rendering message/chat/event created_at", () => {
  it("rejects a message created_at that renders as nothing", () => {
    for (const value of blanks) {
      const parsed = message.safeParse(makeMessage({ created_at: value }));
      expect(parsed.success, JSON.stringify(value)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["created_at"],
              message: "message.created_at must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("rejects a chat created_at that renders as nothing", () => {
    for (const value of blanks) {
      const parsed = chat.safeParse(makeChat({ created_at: value }));
      expect(parsed.success, JSON.stringify(value)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["created_at"],
              message: "chat.created_at must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("rejects an event created_at that renders as nothing", () => {
    for (const value of blanks) {
      const parsed = event.safeParse(makeEvent({ created_at: value }));
      expect(parsed.success, JSON.stringify(value)).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              path: ["created_at"],
              message: "event.created_at must contain visible text when present",
            }),
          ]),
        );
      }
    }
  });

  it("accepts visible timestamps and omission", () => {
    const ts = "2026-12-13T08:47:00Z";
    expect(message.safeParse(makeMessage({ created_at: ts })).success).toBe(true);
    expect(chat.safeParse(makeChat({ created_at: ts })).success).toBe(true);
    expect(event.safeParse(makeEvent({ created_at: ts })).success).toBe(true);
    expect(message.safeParse(makeMessage()).success).toBe(true);
    expect(chat.safeParse(makeChat()).success).toBe(true);
    expect(event.safeParse(makeEvent()).success).toBe(true);
  });
});
