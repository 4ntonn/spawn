import { describe, expect, it } from "vitest";
import {
  captureWorkflowDefinition,
  decodeRetainedDefinition,
  type DefinitionCodec,
  type RetainedDefinition,
  type WorkflowSourceReaders,
} from "../src/backroom-privacy/knowledge-definition-transfer";
import { canonical, hash } from "../src/common";

type TestWorkflow = {
  preset_id: null;
  sources: readonly unknown[];
  nodes: readonly (
    | {
        kind: "generate_video";
        role_id: null;
        recipe_id: null;
        reference_artifact_id: null;
        input_mode?: "text";
        meta?: Record<string, string>;
      }
    | { kind: "render_clip"; source: { kind: string } }
  )[];
};

const CODEC: DefinitionCodec<TestWorkflow> = {
  canonical,
  hash,
  parseCreatorDefinition: (value) => value as TestWorkflow,
  noSecrets: (text) => !/sk-[A-Za-z0-9]{10,}/.test(text),
};

describe("knowledge-definition-transfer key secret and refusal guards", () => {
  it("refuses workflow definitions containing secrets in object property keys on capture and decode", async () => {
    const leakyWorkflow: TestWorkflow = {
      preset_id: null,
      sources: [],
      nodes: [
        {
          kind: "generate_video",
          role_id: null,
          recipe_id: null,
          reference_artifact_id: null,
          input_mode: "text",
          meta: { "sk-secretkey1234567890": "clean-value" },
        },
      ],
    };
    const encodedText = canonical(leakyWorkflow);
    const definitionHash = hash(encodedText);
    const bytes = new TextEncoder().encode(encodedText);

    expect(() =>
      decodeRetainedDefinition(CODEC, {
        selectionId: "sel-1",
        kind: "workflow",
        sha256: definitionHash.slice(7),
        sizeBytes: bytes.length,
        bytes,
      }),
    ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");

    const readers: WorkflowSourceReaders<TestWorkflow> = {
      workflowsForRoom: () => ({
        get: () => ({
          record_version: 1,
          room_id: "room-1",
          workflow_id: "wf-1",
          definition_hash: definitionHash,
          definition: leakyWorkflow,
        }),
      }),
      assertReleaseCurrent: async () => undefined,
    };

    await expect(
      captureWorkflowDefinition(readers, CODEC, {
        room: { owner_id: "owner-1", project_id: "proj-1", room_id: "room-1" },
        libraryId: "wf-1",
        definitionHash,
      }),
    ).rejects.toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
  });

  it("refuses invalid UTF-8 and non-JSON retained bytes with KNOWLEDGE_DEFINITION_IMPORT_REFUSED", () => {
    const badUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
    expect(() =>
      decodeRetainedDefinition(CODEC, {
        selectionId: "sel-1",
        kind: "workflow",
        sha256: "a".repeat(64),
        sizeBytes: badUtf8.length,
        bytes: badUtf8,
      }),
    ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");

    const notJson = "not valid json {{{";
    const notJsonBytes = new TextEncoder().encode(notJson);
    expect(() =>
      decodeRetainedDefinition(CODEC, {
        selectionId: "sel-1",
        kind: "workflow",
        sha256: hash(notJson).slice(7),
        sizeBytes: notJsonBytes.length,
        bytes: notJsonBytes,
      }),
    ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");

    expect(() =>
      decodeRetainedDefinition(CODEC, null as unknown as RetainedDefinition),
    ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
  });

  it("refuses missing workflow entry or malformed render_clip source with KNOWLEDGE_DEFINITION_IMPORT_REFUSED", async () => {
    const missingReaders: WorkflowSourceReaders<TestWorkflow> = {
      workflowsForRoom: () => ({
        get: () => undefined as unknown as ReturnType<ReturnType<WorkflowSourceReaders<TestWorkflow>["workflowsForRoom"]>["get"]>,
      }),
      assertReleaseCurrent: async () => undefined,
    };
    await expect(
      captureWorkflowDefinition(missingReaders, CODEC, {
        room: { owner_id: "owner-1", project_id: "proj-1", room_id: "room-1" },
        libraryId: "wf-missing",
        definitionHash: `sha256:${"a".repeat(64)}`,
      }),
    ).rejects.toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");

    const badNodeWorkflow = {
      preset_id: null,
      sources: [],
      nodes: [{ kind: "render_clip", source: null }],
    };
    const text = canonical(badNodeWorkflow);
    const bytes = new TextEncoder().encode(text);
    expect(() =>
      decodeRetainedDefinition(CODEC, {
        selectionId: "sel-1",
        kind: "workflow",
        sha256: hash(text).slice(7),
        sizeBytes: bytes.length,
        bytes,
      }),
    ).toThrow("KNOWLEDGE_DEFINITION_IMPORT_REFUSED");
  });
});
