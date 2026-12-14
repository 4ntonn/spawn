import { describe, expect, it } from "vitest";
import { chat, event, message } from "../../src/api/schemas";

const blanks = ["", "  ", "\u200b", "\u2800", "\u0085", "\u0000", "\u0007"];
const baseMessage = { message_id: "msg-1", role: "assistant" as const, text: "hi" };
const baseChat = { chat_id: "chat-1", agent_id: "agent-1", messages: [] };
const baseEvent = { event_id: "event-1", sequence: 1, type: "run.started", data: {} };

const expectBlankIssue = (
  parsed: ReturnType<typeof message.safeParse> | ReturnType<typeof chat.safeParse> | ReturnType<typeof event.safeParse>,
  field: string,
  label: string,
) => {
  expect(parsed.success).toBe(false);
  if (!parsed.success) {
    expect(parsed.error.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: [field],
          message: `${label} must contain visible text`,
        }),
      ]),
    );
  }
};

describe("blank-rendering message/chat/event identifiers and event type", () => {
  it("rejects a message_id that renders as nothing", () => {
    for (const value of blanks) {
      expectBlankIssue(
        message.safeParse({ ...baseMessage, message_id: value }),
        "message_id",
        "message.message_id",
      );
    }
  });

  it("rejects chat_id / agent_id that render as nothing", () => {
    for (const field of ["chat_id", "agent_id"] as const) {
      for (const value of blanks) {
        expectBlankIssue(
          chat.safeParse({ ...baseChat, [field]: value }),
          field,
          `chat.${field}`,
        );
      }
    }
  });

  it("rejects event_id / type that render as nothing", () => {
    for (const field of ["event_id", "type"] as const) {
      for (const value of blanks) {
        expectBlankIssue(
          event.safeParse({ ...baseEvent, [field]: value }),
          field,
          `event.${field}`,
        );
      }
    }
  });

  it("accepts real values, including spaces and punctuation", () => {
    expect(message.safeParse(baseMessage).success).toBe(true);
    expect(
      chat.safeParse({ ...baseChat, messages: [baseMessage] }).success,
    ).toBe(true);
    expect(
      chat.safeParse({ chat_id: "chat 1", agent_id: "agent.1", messages: [] })
        .success,
    ).toBe(true);
    const parsed = event.safeParse(baseEvent);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.kind).toBe("run.started");
  });
});
