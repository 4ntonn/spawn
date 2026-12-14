import { describe, expect, it } from "vitest";
import {
  AGENT_DEFINITION_VERSION,
  readPortableAgentDefinition,
  decodeRetainedDefinition,
} from "../src/backroom-privacy/knowledge-definition-transfer";

import { canonical, hash, noSecrets } from "../src/common";

function makeDefinition(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: AGENT_DEFINITION_VERSION,
    name: "Helper",
    systemInstructions: "Be helpful.",
    backstory: "",
    ...overrides,
  };
}

describe("portable agent definition lone combining marks", () => {
  it("rejects a name or systemInstructions made only of lone combining marks", () => {
    // Mn/Me marks with no base character render as nothing of their own,
    // are not Default_Ignorable and survive trim(), so they passed the
    // required-text check while naming nothing and instructing nothing.
    for (const blank of ["\u0301", "\u20d0", "\u0301\u093c"]) {
      for (const field of ["name", "systemInstructions"] as const) {
        expect(
          () => readPortableAgentDefinition(makeDefinition({ [field]: blank })),
          `${field} ${JSON.stringify(blank)}`,
        ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
      }
    }
  });

  it("still accepts combining marks on a visible base, stored unchanged", () => {
    const parsed = readPortableAgentDefinition(
      makeDefinition({ name: "cafe\u0301 helper" }),
    );
    expect(parsed.name).toBe("cafe\u0301 helper");
  });
  it("keeps previously retained agent bytes and hashes readable", () => {
    const codec = {
      canonical,
      hash,
      noSecrets,
      parseCreatorDefinition: (value: unknown) => value as never,
    };
    for (const field of ["name", "systemInstructions"] as const) {
      const definition = makeDefinition({ [field]: "\u0301\u20dd" });
      const raw = canonical(definition);
      const bytes = new TextEncoder().encode(raw);
      const retained = {
        selectionId: "sel-1",
        kind: "agent_definition" as const,
        sha256: hash(raw).slice(7),
        sizeBytes: bytes.length,
        bytes,
      };
      expect(decodeRetainedDefinition(codec, retained)).toEqual({
        kind: "agent_definition",
        definition,
      });
      expect(new TextDecoder().decode(retained.bytes)).toBe(raw);
      expect(() => readPortableAgentDefinition(definition)).toThrow(
        "KNOWLEDGE_DEFINITION_IMPORT_REFUSED",
      );
    }
  });

  it("preserves spacing marks and multilingual visible text on fresh import", () => {
    for (const name of [
      "\u093e",
      "\u0915\u093e",
      "cafe\u0301",
      "می\u200cخواهم",
      "👨‍👩‍👧",
    ]) {
      expect(readPortableAgentDefinition(makeDefinition({ name })).name).toBe(
        name,
      );
    }
  });
});
