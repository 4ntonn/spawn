import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { creatorDefinition } from "../../src/api/creatorPipelineSchemas";
import {
  captureWorkflowDefinition,
  decodeRetainedDefinition,
  type DefinitionCodec,
} from "../src/backroom-privacy/knowledge-definition-transfer";

const canonical = (value: unknown): string =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? "[" + value.map(canonical).join(",") + "]"
      : "{" +
        Object.keys(value)
          .sort()
          .map(
            (k) =>
              JSON.stringify(k) +
              ":" +
              canonical((value as Record<string, unknown>)[k]),
          )
          .join(",") +
        "}";

const sha256 = (value: string) =>
  "sha256:" + createHash("sha256").update(value).digest("hex");

const realDeps: DefinitionCodec<ReturnType<typeof creatorDefinition.parse>> = {
  canonical,
  hash: sha256,
  parseCreatorDefinition: (value) => creatorDefinition.parse(value),
  noSecrets: () => true,
};

const room = {
  owner_id: "source-owner",
  project_id: "source-project",
  room_id: "source-room",
};

describe("knowledge-definition-transfer parseCreatorDefinition refusal boundary", () => {
  it("maps creatorDefinition.parse rejections in decodeRetainedDefinition to KNOWLEDGE_DEFINITION_IMPORT_REFUSED", () => {
    const malformed = {
      version: 1,
      name: "Broken workflow",
      preset_id: null,
      sources: [],
      nodes: [],
    };
    const raw = canonical(malformed);
    const bytes = new TextEncoder().encode(raw);

    expect(() =>
      decodeRetainedDefinition(realDeps, {
        selectionId: "selected",
        kind: "workflow",
        sha256: sha256(raw).slice(7),
        sizeBytes: bytes.length,
        bytes,
      }),
    ).toThrow(/^KNOWLEDGE_DEFINITION_IMPORT_REFUSED$/);
  });

  it("maps creatorDefinition.parse rejections in captureWorkflowDefinition to KNOWLEDGE_DEFINITION_IMPORT_REFUSED", async () => {
    const malformed = {
      version: 1,
      name: "Broken workflow",
      preset_id: null,
      sources: [],
      nodes: [],
    };
    const definitionHash = sha256(canonical(malformed));
    const entry = {
      record_version: 1,
      room_id: room.room_id,
      workflow_id: "saved-workflow",
      definition_hash: definitionHash,
      definition: malformed as unknown as ReturnType<
        typeof creatorDefinition.parse
      >,
    };
    const readers = {
      workflowsForRoom: () => ({
        get: () => entry,
      }),
      assertReleaseCurrent: async () => undefined,
    };

    await expect(
      captureWorkflowDefinition(readers, realDeps, {
        room,
        libraryId: "saved-workflow",
        definitionHash,
      }),
    ).rejects.toThrow(/^KNOWLEDGE_DEFINITION_IMPORT_REFUSED$/);
  });
});
