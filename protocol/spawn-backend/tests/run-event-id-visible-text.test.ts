import { describe, expect, it } from "vitest";
import { chat, event, message } from "../../src/api/schemas";

describe("blank-rendering run and event identifiers", () => {
  it("accepts visible run identifiers", () => {
    expect(
      message.safeParse({
        message_id: "m1",
        role: "user",
        text: "hi",
        run_id: "run-1",
      }).success,
    ).toBe(true);
    expect(
      event.safeParse({
        event_id: "e1",
        sequence: 1,
        type: "started",
        actor_agent_id: "agent-1",
        data: {},
        run_id: "run-1",
        attempt_id: "attempt-1",
      }).success,
    ).toBe(true);
  });

  it("rejects control and annotation-only run identifiers", () => {
    for (const runId of ["\u0007", "\uFFF9", "\u{13430}"]) {
      expect(
        message.safeParse({
          message_id: "m1",
          role: "user",
          text: "hi",
          run_id: runId,
        }).success,
      ).toBe(false);
      expect(
        chat.safeParse({
          chat_id: "c1",
          agent_id: "agent-1",
          messages: [],
          active_run_id: runId,
        }).success,
      ).toBe(false);
      for (const field of ["actor_agent_id", "run_id", "attempt_id"] as const) {
        expect(
          event.safeParse({
            event_id: "e1",
            sequence: 1,
            type: "started",
            data: {},
            [field]: runId,
          }).success,
        ).toBe(false);
      }
    }
  });
});
