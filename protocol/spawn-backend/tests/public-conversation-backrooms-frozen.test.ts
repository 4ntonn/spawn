import { describe, expect, it } from "vitest";
import {
  listConversationTargets,
  PUBLIC_CONVERSATION_BACKROOMS,
} from "../src/external-work/agent-conversations";

describe("public conversation backroom table", () => {
  it("cannot be rewritten through its export", () => {
    expect(Object.isFrozen(PUBLIC_CONVERSATION_BACKROOMS)).toBe(true);
    for (const room of PUBLIC_CONVERSATION_BACKROOMS) {
      expect(Object.isFrozen(room)).toBe(true);
    }
    expect(() =>
      (PUBLIC_CONVERSATION_BACKROOMS[0] as { name: string }).name = "REWRITTEN-00",
    ).toThrow();
    expect(listConversationTargets().backrooms[0]?.name).toBe("VESPER-04");
  });
});
