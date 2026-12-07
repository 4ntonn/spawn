import { describe, expect, it } from "vitest";
import { config, room } from "../../src/api/roomSchemas";

// `room` and `config` are the shared room-read parser. CONTRIBUTING.md
// ("Configuration and transport boundaries", #19) keeps empty research and
// video drafts valid and leaves retained rooms over the 16-question /
// 32-shot write caps to the server's compatibility rules.

const shot = (n: number) => ({
  shot_id: `shot-${n}`,
  description: "Shot",
  duration_seconds: null,
});
const video = (count: number) => ({
  kind: "video" as const,
  storyboard: "",
  shots: Array.from({ length: count }, (_, i) => shot(i + 1)),
});
const research = (count: number) => ({
  kind: "research" as const,
  questions: Array.from({ length: count }, (_, i) => `Question ${i + 1}?`),
  citation_policy: "provided_sources_only" as const,
});

const readRoom = (roomConfig: ReturnType<typeof video> | ReturnType<typeof research>) => ({
  room_id: "room-1",
  project_id: "proj-1",
  revision: 3,
  kind: roomConfig.kind,
  name: "Draft room",
  description: "",
  visibility: "private" as const,
  brief: "",
  config: roomConfig,
  roles: [],
  context: [],
  linked_tasks: [],
  artifacts: [],
  capabilities: [],
  session: null,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
});

describe("room config read compatibility", () => {
  it("decodes an empty video draft and an empty research draft", () => {
    expect(config.safeParse(video(0)).success).toBe(true);
    expect(config.safeParse(research(0)).success).toBe(true);
    expect(room.safeParse(readRoom(video(0))).success).toBe(true);
    expect(room.safeParse(readRoom(research(0))).success).toBe(true);
  });

  it("decodes a retained room over the write caps", () => {
    expect(config.safeParse(video(33)).success).toBe(true);
    expect(config.safeParse(research(17)).success).toBe(true);
    expect(room.safeParse(readRoom(video(40))).success).toBe(true);
    expect(room.safeParse(readRoom(research(20))).success).toBe(true);
  });

  it("keeps the per-entry rules", () => {
    expect(
      config.safeParse({ ...video(0), shots: [shot(1), shot(1)] }).success,
    ).toBe(false);
    expect(
      config.safeParse({ ...video(0), shots: [{ ...shot(1), duration_seconds: 0 }] }).success,
    ).toBe(false);
    expect(
      config.safeParse({ ...research(0), questions: ["Why?", " Why? "] }).success,
    ).toBe(false);
    expect(config.safeParse({ ...research(0), questions: ["   "] }).success).toBe(false);
  });
});
