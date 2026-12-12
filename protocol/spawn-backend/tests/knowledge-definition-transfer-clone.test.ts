import { describe, expect, it, vi } from "vitest";
import { captureWorkflowDefinition } from "../src/backroom-privacy/knowledge-definition-transfer";

describe("captureWorkflowDefinition non-cloneable input guard", () => {
  it("refuses non-cloneable inputs with KNOWLEDGE_DEFINITION_IMPORT_REFUSED instead of raw DataCloneError", async () => {
    const readers = {
      workflowsForRoom: vi.fn(),
      assertReleaseCurrent: vi.fn(),
    } as any;
    const deps = {
      canonical: vi.fn(),
      hash: vi.fn(),
      parseCreatorDefinition: vi.fn(),
      noSecrets: vi.fn(() => true),
    } as any;

    const withFn = {
      room: { owner_id: "o1", project_id: "p1", room_id: "r1" },
      libraryId: "lib1",
      definitionHash: "sha256:" + "a".repeat(64),
      extra: () => {},
    };

    await expect(
      captureWorkflowDefinition(readers, deps, withFn as any),
    ).rejects.toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
    expect(readers.assertReleaseCurrent).not.toHaveBeenCalled();

    await expect(
      captureWorkflowDefinition(readers, deps, Symbol("bad") as any),
    ).rejects.toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
  });
});
