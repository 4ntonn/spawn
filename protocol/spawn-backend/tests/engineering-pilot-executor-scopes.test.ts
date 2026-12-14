import { describe, expect, it } from "vitest";
import { pilotExecutorScopes } from "../src/external-work/engineering-pilot";

describe("engineering pilot executor scopes", () => {
  it("cannot be widened through the export", () => {
    expect(Object.isFrozen(pilotExecutorScopes)).toBe(true);
    expect(() =>
      (pilotExecutorScopes as unknown as string[]).push("admin:all"),
    ).toThrow(TypeError);
    expect([...pilotExecutorScopes]).toEqual([
      "rooms:read_selected",
      "jobs:read_assigned",
      "jobs:accept",
      "jobs:progress",
      "jobs:submit",
      "artifacts:write_job",
    ]);
  });
});
