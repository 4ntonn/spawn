import { describe, expect, it } from "vitest";
import { run, runDiagnostics, session } from "../../src/api/schemas";

describe("API schemas run transform", () => {
  it("merges partial usage object with top-level spent_micro_usd and held_micro_usd", () => {
    const parsed = run.parse({
      run_id: "run-1",
      revision: 1,
      state: "running",
      spent_micro_usd: "1200",
      held_micro_usd: "500",
      usage: { spent_micro_usd: "1200" },
    });
    expect(parsed.usage).toEqual({
      spent_micro_usd: "1200",
      held_micro_usd: "500",
    });

    const emptyUsage = run.parse({
      run_id: "run-2",
      revision: 1,
      state: "succeeded",
      spent_micro_usd: "300",
      held_micro_usd: "0",
      usage: {},
    });
    expect(emptyUsage.usage).toEqual({
      spent_micro_usd: "300",
      held_micro_usd: "0",
    });
  });

  it("selects the attempt with the highest attempt number regardless of array order", () => {
    const parsed = run.parse({
      run_id: "run-3",
      revision: 2,
      state: "succeeded",
      attempts: [
        { attempt_id: "att-2", number: 2, state: "succeeded", error_code: null },
        { attempt_id: "att-1", number: 1, state: "failed", error_code: "TIMEOUT" },
      ],
    });
    expect(parsed.attempt_id).toBe("att-2");
    expect(parsed.attempt_count).toBe(2);
    expect(parsed.error).toBeNull();
  });
});

describe("API session collaboration capabilities", () => {
  const capabilities = {
    list_agents: false,
    list_tasks: false,
    list_chats: false,
    save_user_memory: false,
    publish_projection: false,
    wallet_auth: false,
    token_launch: false,
    live_inference: false,
  };

  it("preserves explicit availability and accepts older sessions", () => {
    const input = { authenticated: false, project_id: null, capabilities };
    expect(session.parse(input).capabilities).not.toHaveProperty("research_exchange");
    expect(session.parse(input).capabilities).not.toHaveProperty("engineering_coordination");

    expect(session.parse({
      ...input,
      authenticated: true,
      project_id: "project-1",
      capabilities: { ...capabilities, research_exchange: true, engineering_coordination: false },
    }).capabilities).toMatchObject({ research_exchange: true, engineering_coordination: false });
  });

  it("rejects a non-boolean collaboration capability", () => {
    const parsed = session.safeParse({
      authenticated: false,
      project_id: null,
      capabilities: { ...capabilities, engineering_coordination: "false" },
    });
    expect(parsed.success).toBe(false);
  });
});

describe("API runDiagnostics call_id uniqueness", () => {
  const baseCall = (call_id: string) => ({
    call_id,
    state: "settled" as const,
    held_micro_usd: "100",
    spent_micro_usd: "80",
    diagnostic: { version: 1 as const, evidence_complete: true },
  });

  it("rejects duplicate call_id entries and accepts distinct call_ids", () => {
    expect(
      runDiagnostics.safeParse({
        calls: [baseCall("call-1"), baseCall("call-2")],
      }).success,
    ).toBe(true);
    expect(
      runDiagnostics.safeParse({
        calls: [baseCall("call-1"), baseCall("call-1")],
      }).success,
    ).toBe(false);
  });
});
