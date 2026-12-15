import { describe, expect, it } from "vitest";
import {
  discoveryDistricts,
  discoveryRoomById,
  discoveryRooms,
  getDiscoveryRoom,
} from "../../src/features/backrooms/discovery/catalog";

describe("discovery catalogue is immutable shared data", () => {
  it("deep-freezes districts, rooms and their nested arrays", () => {
    const room = discoveryRooms[0]!;
    expect(Object.isFrozen(discoveryDistricts)).toBe(true);
    expect(Object.isFrozen(discoveryDistricts[0]!.topics)).toBe(true);
    expect(Object.isFrozen(discoveryDistricts[0]!.topics[0])).toBe(true);
    expect(Object.isFrozen(discoveryRooms)).toBe(true);
    expect(Object.isFrozen(room)).toBe(true);
    expect(Object.isFrozen(room.tags)).toBe(true);
    expect(Object.isFrozen(room.workflow)).toBe(true);
    expect(Object.isFrozen(room.workflow[0])).toBe(true);
    expect(Object.isFrozen(room.residents)).toBe(true);
    expect(() => {
      (room.tags as string[]).push("injected");
    }).toThrow();
    expect(getDiscoveryRoom(room.id)).toBe(room);
  });

  it("writing to the exported index copy does not rewrite lookups", () => {
    const room = discoveryRooms[0]!;
    const copy = discoveryRoomById as Map<string, typeof room>;
    copy.delete(room.id);
    copy.set("INJECTED-00", room);
    expect(getDiscoveryRoom(room.id)).toBe(room);
    expect(getDiscoveryRoom("INJECTED-00")).toBeUndefined();
  });
});
