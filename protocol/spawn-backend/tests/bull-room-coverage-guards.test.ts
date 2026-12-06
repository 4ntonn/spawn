import { expect, it } from "vitest";
import { DomainError } from "../src/common";
import { assessBullRoomCoverage } from "../src/external-work/bull-room-coverage";

const validCatalogue = {
  version: 1 as const,
  rooms: [
    {
      id: "room-alpha",
      definition_hash: "sha256:" + "a".repeat(64),
      input: "brief",
      deliverable: "report",
      acceptance: "complete",
      stages: [{ id: "draft", contributor: "agent" as const, evidence: "text" as const }],
      exchanges: [],
    },
  ],
  native_targets: [],
};

it("rejects malformed coverage catalogues with DomainError BULL_COVERAGE_CATALOGUE_INVALID (422) instead of raw ZodError", async () => {
  await expect(assessBullRoomCoverage({ version: 2 })).rejects.toSatisfy(
    (err: unknown) => err instanceof DomainError && err.code === "BULL_COVERAGE_CATALOGUE_INVALID" && err.status === 422,
  );
  await expect(assessBullRoomCoverage(null)).rejects.toSatisfy(
    (err: unknown) => err instanceof DomainError && err.code === "BULL_COVERAGE_CATALOGUE_INVALID" && err.status === 422,
  );
});

it("treats explicit undefined entries in Partial<BullCoverageLimits> as defaults instead of crashing CoverageBudget", async () => {
  const report = await assessBullRoomCoverage(validCatalogue, undefined, {
    maxPages: undefined,
    maxOffers: undefined,
  });
  expect(report.rooms).toHaveLength(1);
  expect(report.rooms[0]?.id).toBe("room-alpha");
});
