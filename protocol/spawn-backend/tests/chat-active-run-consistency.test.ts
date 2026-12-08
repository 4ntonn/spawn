import { describe, expect, it } from "vitest";
import { chat } from "../../src/api/schemas";

function makeChat(overrides: {
  runAgentId?: string;
  runId?: string;
  activeRunId?: string | null;
  includeRun?: boolean;
} = {}) {
  const {
    runAgentId = "agent-1",
    runId = "run-1",
    activeRunId = "run-1",
    includeRun = true,
  } = overrides;
  return {
    chat_id: "chat-1",
    agent_id: "agent-1",
    messages: [],
    ...(includeRun
      ? {
          active_run: {
            run_id: runId,
            revision: 1,
            state: "succeeded" as const,
            agent_id: runAgentId,
          },
        }
      : {}),
    active_run_id: activeRunId,
  };
}

describe("chat.active_run consistency", () => {
  it("accepts a matching active_run and omitted/null active_run_id or run", () => {
    expect(chat.safeParse(makeChat()).success).toBe(true);
    expect(chat.safeParse(makeChat({ activeRunId: null })).success).toBe(true);
    expect(chat.safeParse(makeChat({ includeRun: false })).success).toBe(true);
  });

  it("rejects an active_run_id that differs from active_run.run_id", () => {
    const parsed = chat.safeParse(makeChat({ activeRunId: "run-2" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["active_run_id"],
            message: "chat.active_run_id must match chat.active_run.run_id",
          }),
        ]),
      );
    }
  });

  it("rejects an active_run.agent_id that differs from chat.agent_id", () => {
    const parsed = chat.safeParse(makeChat({ runAgentId: "agent-2" }));
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: ["active_run", "agent_id"],
            message: "chat.active_run.agent_id must match chat.agent_id",
          }),
        ]),
      );
    }
  });
});
