import { describe, expect, it } from "vitest";
import {
  AGENT_DEFINITION_VERSION,
  readPortableAgentDefinition,
} from "../src/backroom-privacy/knowledge-definition-transfer";

const definition = (patch: Record<string, string>) => ({
  schemaVersion: AGENT_DEFINITION_VERSION,
  name: "Helper",
  systemInstructions: "Be helpful.",
  backstory: "",
  ...patch,
});

describe("portable agent definition blank-rendering text", () => {
  it("refuses a blank-rendering-only name or system instructions", () => {
    // trim() strips none of these, so a name/instructions made only of
    // them passed the non-empty check yet displays as nothing.
    for (const blank of ["\u2800", "\u200b", "\u115f\u1160", "\u3164", "\uffa0", "\u0085", " \u2800 ", "\u0000", "\u0007", "\u001b", "\u007f", "\uFFF9", "\u{13430}"])
      for (const field of ["name", "systemInstructions"])
        expect(() =>
          readPortableAgentDefinition(definition({ [field]: blank })),
        ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
  });

  it("keeps visible text with joiners and an empty backstory", () => {
    expect(
      readPortableAgentDefinition(
        definition({ name: "portrait\u200dteam", backstory: "\u2800" }),
      ),
    ).toMatchObject({ name: "portrait\u200dteam" });
  });
});
