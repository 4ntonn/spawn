import { describe, expect, it } from "vitest";
// @ts-expect-error untyped .mjs module without a .d.mts declaration
import { crossWorkspaceResearchExchange } from "../src/core/research-cross-workspace.mjs";

const stubAuthority = {
  sql: {
    exec() {
      throw new Error("sql should not be called for invalid command");
    },
  },
  auth: {
    withCurrentManagedSession() {
      throw new Error("auth should not be called for invalid command");
    },
    withCurrentManagedSessions() {
      throw new Error("auth should not be called for invalid command");
    },
  },
  hash: () => "sha256:" + "0".repeat(64),
  noSecrets: () => true,
  observeRoom: async () => {
    throw new Error("observeRoom should not be called for invalid command");
  },
  observeDestinationReceipt: async () => {
    throw new Error("observeDestinationReceipt should not be called for invalid command");
  },
  now: () => 1000,
};

describe("crossWorkspaceResearchExchange command canonicalization guards", () => {
  it("normalizes non-canonical, oversized, deep, throwing-getter, and revoked-proxy commands to RESEARCH_CROSS_COMMAND", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { nested: deep };

    const throwingGetter = Object.defineProperty({}, "operation", {
      enumerable: true,
      get() {
        throw new TypeError("getter failed");
      },
    });
    const revocable = Proxy.revocable({}, {});
    revocable.revoke();

    const invalidCommands: unknown[] = [
      undefined,
      null,
      [],
      "join",
      42,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1n,
      Symbol("cmd"),
      () => {},
      new Date(),
      new Map(),
      { operation: "\ud800" },
      { operation: "join", extra: Number.NaN },
      { operation: "join", extra: undefined },
      { operation: "join", payload: "x".repeat(70_000) },
      circular,
      deep,
      throwingGetter,
      revocable.proxy,
    ];

    for (const raw of invalidCommands) {
      await expect(
        crossWorkspaceResearchExchange(stubAuthority, {}, raw),
      ).rejects.toThrow("RESEARCH_CROSS_COMMAND");
    }
  });
});
