import { describe, expect, it } from "vitest";
import { CapabilityPublication } from "../src/core/capability-publication";
import { PLATFORM_ROOM_SEED_CONFIGURATION } from "./fixtures/backrooms-public";
import { TestSql } from "./sql";

// A corrupt owner_room_directory row is a directory outage, not a caller
// error: the published branch must surface the reader's retryable
// PUBLIC_BACKROOM_UNAVAILABLE (503) instead of a raw SyntaxError/ZodError
// (which the HTTP layer reports as a non-retryable 500), and a withdrawn
// row whose principal no longer parses stays an authoritative rejection
// (null), as the safeParse in that branch already intends.
function directory(sql: TestSql) {
  return new CapabilityPublication({
    sql,
    transaction: (fn) => sql.transaction(fn),
    configuration: PLATFORM_ROOM_SEED_CONFIGURATION,
    readOwned: async () => null,
    readPlatform: async () => [],
    platform: async () => [],
    approvals: async (pins) => pins.map(() => null),
  });
}

describe("corrupt owner room directory rows", () => {
  it("reports a published row with an unparseable principal as unavailable", async () => {
    const sql = new TestSql();
    try {
      sql.exec(
        "CREATE TABLE owner_room_directory(room_id TEXT PRIMARY KEY, principal TEXT, revision INTEGER, projection TEXT)",
      );
      sql.exec(
        "INSERT INTO owner_room_directory VALUES ('room_000', 'not-json', 1, '{}')",
      );
      await expect(directory(sql).resolve("room_000")).rejects.toMatchObject({
        code: "PUBLIC_BACKROOM_UNAVAILABLE",
        status: 503,
      });
    } finally {
      sql.db.close();
    }
  });

  it("keeps a withdrawn row with an unparseable principal rejected", async () => {
    const sql = new TestSql();
    try {
      sql.exec(
        "CREATE TABLE owner_room_directory(room_id TEXT PRIMARY KEY, principal TEXT, revision INTEGER, projection TEXT)",
      );
      sql.exec(
        "INSERT INTO owner_room_directory VALUES ('room_000', 'not-json', 1, NULL)",
      );
      await expect(directory(sql).resolve("room_000")).resolves.toBeNull();
    } finally {
      sql.db.close();
    }
  });
});
