import { describe, expect, it } from "vitest";
import { bullCoverageCatalogue } from "../src/external-work/bull-room-coverage";

const catalogue = (nativeRoomId: string) => ({
  version: 1,
  rooms: [
    {
      id: "blueprint-a",
      definition_hash: `sha256:${"a".repeat(64)}`,
      input: "brief",
      deliverable: "report",
      acceptance: "reviewed",
      stages: [{ id: "draft", contributor: "agent", evidence: "text" }],
      exchanges: [{ target: "native-a", request: "peer review" }],
    },
  ],
  native_targets: [{ id: "native-a", room_id: nativeRoomId }],
});

describe("bull coverage catalogue native targets", () => {
  it("refuses a native room id that is a catalogue identity", () => {
    expect(bullCoverageCatalogue.safeParse(catalogue("blueprint-a")).success).toBe(false);
    expect(bullCoverageCatalogue.safeParse(catalogue("native-a")).success).toBe(false);
    expect(bullCoverageCatalogue.safeParse(catalogue("room_native_1")).success).toBe(true);
  });
});
