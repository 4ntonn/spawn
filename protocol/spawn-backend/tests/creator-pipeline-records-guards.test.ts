import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { DomainError, hash, type SqlLike } from "../src/common";
import { CreatorPipelineRecords } from "../src/core/creator-pipeline-records";

function makeDb(): { db: DatabaseSync; sql: SqlLike } {
  const db = new DatabaseSync(":memory:");
  const sql: SqlLike = {
    exec<T = Record<string, unknown>>(query: string, ...params: unknown[]) {
      const stmt = db.prepare(query);
      if (stmt.columns().length > 0) {
        return stmt.all(...(params as never[])) as T[];
      }
      stmt.run(...(params as never[]));
      return [] as T[];
    },
  };
  return { db, sql };
}

const scope = { owner_id: "owner-1", project_id: "proj-1" };

describe("creator-pipeline-records guards", () => {
  it("rejects negative retainedEvidenceBytes and corrupt archive usage in archive()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope, 50);
      const largePayload = { proposal_id: "p1", text: "x".repeat(120) };
      records.put("proposal", "room-1", "p1", largePayload);

      // Negative retainedEvidenceBytes must not shrink size below archiveBytes cap
      expect(() =>
        records.archive("proposal", "room-1", "p1", largePayload, "2026-12-01T00:00:00.000Z", -140),
      ).toThrow(expect.objectContaining({ code: "CREATOR_ARCHIVE_CAPACITY", status: 409 }));

      // Corrupt negative usage in creator_archive_usage must fail closed
      const small = { proposal_id: "p2", text: "ok" };
      records.put("proposal", "room-1", "p2", small);
      db.prepare("INSERT INTO creator_archive_usage VALUES(?,?,?)").run(
        scope.owner_id,
        scope.project_id,
        -1000,
      );
      expect(() =>
        records.archive("proposal", "room-1", "p2", small, "2026-12-01T00:00:00.000Z", 0),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }));
    } finally {
      db.close();
    }
  });

  it("throws DomainError 409 CREATOR_RECORD_ARCHIVED when archiving an already-archived record", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope, 10_000);
      const prop = { proposal_id: "p1", ok: true };
      records.put("proposal", "room-1", "p1", prop);
      records.archive("proposal", "room-1", "p1", prop, "2026-12-01T00:00:00.000Z");

      let caught: unknown;
      try {
        records.archive("proposal", "room-1", "p1", prop, "2026-12-01T00:01:00.000Z");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CREATOR_RECORD_ARCHIVED");
      expect((caught as DomainError).status).toBe(409);
    } finally {
      db.close();
    }
  });

  it("validates now in pruneReviews() and limit in all()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      records.put("review", "room-1", "rev-1", { expires_at: 2_000_000_000 });
      records.put("review", "room-1", "rev-2", { expires_at: 2_000_000_000 });

      for (const badNow of [Number.POSITIVE_INFINITY, Number.NaN, -1, 1.5]) {
        expect(() => records.pruneReviews("room-1", badNow)).toThrow(
          expect.objectContaining({ code: "CREATOR_RETENTION_INVALID", status: 422 }),
        );
      }
      // Unexpired reviews must still be intact
      expect(records.count("review", "room-1")).toBe(2);

      for (const badLimit of [-1, 0, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        expect(() => records.all("review", "room-1", badLimit)).toThrow(
          expect.objectContaining({ code: "CREATOR_RETENTION_INVALID", status: 422 }),
        );
      }
      expect(records.all("review", "room-1", 1)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("maps corrupt JSON in read() to DomainError 500 CREATOR_RECORD_CORRUPT", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "proposal",
        "bad-1",
        scope.owner_id,
        scope.project_id,
        "room-1",
        "{corrupt",
        "sha256:0",
      );
      let caught: unknown;
      try {
        records.read("proposal", "room-1", "bad-1");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DomainError);
      expect((caught as DomainError).code).toBe("CREATOR_RECORD_CORRUPT");
      expect((caught as DomainError).status).toBe(500);
    } finally {
      db.close();
    }
  });

  it("validates run structure, pipeline_id, and next_attempt_at in put()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      expect(() => records.put("proposal", "room-1", "u1", undefined)).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
      );
      expect(() => records.put("run", "room-1", "r1", {})).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
      );
      expect(() =>
        records.put("run", "room-1", "r2", { run: { pipeline_id: "" } }),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      // Blank-rendering-only ids survive trim() but name no pipeline a
      // reader can see; they must not be indexed as a run's pipeline.
      for (const blank of ["\u2800", "\u200B", "\u115F", "\u0085"]) {
        expect(() =>
          records.put("run", "room-1", "r-blank", { run: { pipeline_id: blank } }),
        ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      }
      for (const badNext of [Number.NaN, Number.POSITIVE_INFINITY, -10, 0, 1.5, "100"]) {
        expect(() =>
          records.put("run", "room-1", "r3", {
            run: {
              pipeline_id: "pipe-1",
              automation: { next_attempt_at: badNext },
            },
          }),
        ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      }
    } finally {
      db.close();
    }
  });

  it("maps corrupt JSON in retentionRuns() and pruneReviews() to DomainError 500 CREATOR_RECORD_CORRUPT", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "run",
        "bad-run-1",
        scope.owner_id,
        scope.project_id,
        "room-2",
        "{corrupt",
        "sha256:0",
      );
      let caughtRun: unknown;
      try {
        records.retentionRuns("room-1");
      } catch (err) {
        caughtRun = err;
      }
      expect(caughtRun).toBeInstanceOf(DomainError);
      expect((caughtRun as DomainError).code).toBe("CREATOR_RECORD_CORRUPT");
      expect((caughtRun as DomainError).status).toBe(500);

      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "review",
        "bad-rev-1",
        scope.owner_id,
        scope.project_id,
        "room-1",
        "{corrupt",
        "sha256:0",
      );
      let caughtReview: unknown;
      try {
        records.pruneReviews("room-1", 1_700_000_000_000);
      } catch (err) {
        caughtReview = err;
      }
      expect(caughtReview).toBeInstanceOf(DomainError);
      expect((caughtReview as DomainError).code).toBe("CREATOR_RECORD_CORRUPT");
      expect((caughtReview as DomainError).status).toBe(500);
    } finally {
      db.close();
    }
  });

  it("refuses to archive a proposal that was never stored", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      expect(() =>
        records.archive("proposal", "room-1", "never-stored", { title: "phantom" }, "2026-12-02T00:00:00.000Z"),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND", status: 404 }));
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM creator_record_archive").get() as { n: number },
      ).toEqual({ n: 0 });
      records.put("proposal", "room-1", "never-stored", { title: "real" });
      expect(records.read<{ title: string }>("proposal", "room-1", "never-stored")).toEqual({ title: "real" });
    } finally {
      db.close();
    }
  });

  it("refuses to archive a planning_goal that was never stored", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      expect(() =>
        records.archive("planning_goal", "room-1", "never-stored-goal", { goal: "phantom" }, "2026-12-02T00:00:00.000Z"),
      ).toThrow(expect.objectContaining({ code: "NOT_FOUND", status: 404 }));
    } finally {
      db.close();
    }
  });

  it("still archives a stored proposal and reads it back", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      records.put("proposal", "room-1", "prop-1", { title: "hello" });
      records.archive("proposal", "room-1", "prop-1", { title: "hello" }, "2026-12-02T00:00:00.000Z");
      expect(records.read<{ title: string }>("proposal", "room-1", "prop-1")).toEqual({ title: "hello" });
    } finally {
      db.close();
    }
  });

  it("keeps the existing run guard: a never-stored run still fails scope conflict", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      expect(() =>
        records.archive("run", "room-1", "never-stored-run",
          { run: { run_id: "never-stored-run", pipeline_id: "pipe-1" } },
          "2026-12-02T00:00:00.000Z"),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_SCOPE_CONFLICT", status: 409 }));
    } finally {
      db.close();
    }
  });

  it("rejects a run whose body run_id is not its storage id in put() and archive()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      // A body run_id that differs from the storage id must fail fast: the
      // continuation rows are keyed by the storage id while
      // creatorContinuations() reports the run_id from the body, so a
      // mismatch makes recordCreatorContinuationFailure() silently no-op
      // (it looks the record up by the body's run_id and finds nothing).
      for (const badRunId of ["other-run", 42, null]) {
        expect(() =>
          records.put("run", "room-1", "r1", {
            run: { run_id: badRunId, pipeline_id: "pipe-1" },
          }),
        ).toThrow(
          expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
        );
      }
      expect(records.count("run", "room-1")).toBe(0);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM creator_run_continuations").get() as { n: number },
      ).toEqual({ n: 0 });
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM creator_run_index").get() as { n: number },
      ).toEqual({ n: 0 });

      // A body without run_id stays accepted (legacy rows predate the field;
      // the continuation reader already fails closed on those).
      records.put("run", "room-1", "r1", { run: { pipeline_id: "pipe-1" } });
      expect(records.count("run", "room-1")).toBe(1);

      // A matching run_id is accepted and reads back unchanged.
      records.put("run", "room-1", "r2", {
        run: { run_id: "r2", pipeline_id: "pipe-1" },
      });
      expect(
        records.read<{ run: { run_id: string } }>("run", "room-1", "r2"),
      ).toEqual({ run: { run_id: "r2", pipeline_id: "pipe-1" } });

      // Archiving under a foreign body run_id is rejected the same way and
      // leaves the live record intact.
      expect(() =>
        records.archive(
          "run",
          "room-1",
          "r2",
          { run: { run_id: "other-run", pipeline_id: "pipe-1" } },
          "2026-12-02T00:00:00.000Z",
        ),
      ).toThrow(
        expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
      );
      expect(
        records.read<{ run: { run_id: string } }>("run", "room-1", "r2"),
      ).toEqual({ run: { run_id: "r2", pipeline_id: "pipe-1" } });
    } finally {
      db.close();
    }
  });

  it("reports a valid-JSON wrong-shape stored record as CREATOR_RECORD_CORRUPT", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope, 50);
      const prop = { proposal_id: "p1", text: "hello" };
      records.put("proposal", "room-1", "p1", prop);
      for (const body of ["null", '"x"', "42", "true", "[]"]) {
        // Keep body_hash matching so only the shape guard can reject the row.
        db.prepare(
          "UPDATE creator_records SET body=?, body_hash=? WHERE kind=? AND id=?",
        ).run(body, hash(JSON.parse(body)), "proposal", "p1");
        expect(() => records.read("proposal", "room-1", "p1")).toThrow(
          expect.objectContaining({ code: "CREATOR_RECORD_CORRUPT", status: 500 }),
        );
      }
    } finally {
      db.close();
    }
  });

  it("rejects non-object and unserializable values in put() and archive() with DomainError 422 instead of bricking read()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      for (const bad of [null, "x", 42, true, [], { toJSON: () => [1, 2] }, { n: 1n }, circular]) {
        expect(() => records.put("proposal", "room-1", "bad-put", bad)).toThrow(
          expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
        );
      }
      expect(records.count("proposal", "room-1")).toBe(0);

      records.put("proposal", "room-1", "p1", { title: "valid" });
      for (const bad of [null, "x", 42, true, [], { toJSON: () => null }, { n: 1n }, circular]) {
        expect(() =>
          records.archive("proposal", "room-1", "p1", bad, "2026-12-02T00:00:00.000Z"),
        ).toThrow(
          expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }),
        );
      }
      expect(records.read<{ title: string }>("proposal", "room-1", "p1")).toEqual({ title: "valid" });
    } finally {
      db.close();
    }
  });

  it("snapshots put() and archive() once so getters and toJSON() cannot bypass run validation or corrupt body_hash", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);

      // A getter whose value changes across reads must not cause body vs body_hash mismatch.
      let titleReads = 0;
      const fluctuating = {
        get title() {
          titleReads++;
          return titleReads === 1 ? "first" : "second";
        },
      };
      records.put("proposal", "room-1", "p-getter", fluctuating);
      expect(titleReads).toBe(1);
      expect(records.read<{ title: string }>("proposal", "room-1", "p-getter")).toEqual({
        title: "first",
      });

      // Archiving a fluctuating getter object must also serialize once and remain readable.
      let archReads = 0;
      const archFluctuating = {
        get title() {
          archReads++;
          return archReads === 1 ? "archived-first" : "archived-second";
        },
      };
      records.archive("proposal", "room-1", "p-getter", archFluctuating, "2026-12-02T00:00:00.000Z");
      expect(archReads).toBe(1);
      expect(records.read<{ title: string }>("proposal", "room-1", "p-getter")).toEqual({
        title: "archived-first",
      });

      // A toJSON() payload that swaps run_id or empties pipeline_id must not bypass run validation.
      expect(() =>
        records.put("run", "room-1", "r-tojson", {
          run: { run_id: "r-tojson", pipeline_id: "pipe-1" },
          toJSON() {
            return { run: { run_id: "foreign-run", pipeline_id: "" } };
          },
        }),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      expect(records.count("run", "room-1")).toBe(0);

      // Same toJSON() bypass in archive() must be rejected and keep the live run intact.
      records.put("run", "room-1", "r-arch", { run: { run_id: "r-arch", pipeline_id: "pipe-1" } });
      expect(() =>
        records.archive(
          "run",
          "room-1",
          "r-arch",
          {
            run: { run_id: "r-arch", pipeline_id: "pipe-1" },
            toJSON() {
              return { run: { run_id: "foreign-run", pipeline_id: "pipe-1" } };
            },
          },
          "2026-12-02T00:00:00.000Z",
        ),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      expect(records.read<{ run: { run_id: string } }>("run", "room-1", "r-arch")).toEqual({
        run: { run_id: "r-arch", pipeline_id: "pipe-1" },
      });
    } finally {
      db.close();
    }
  });

  it("enforces run shape, indexed pipeline_id, and finite next_attempt_at when archiving a run", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope);
      const original = { run: { run_id: "r1", pipeline_id: "p1" } };
      records.put("run", "room", "r1", original);

      // Blank pipeline_id, non-object run, and non-finite next_attempt_at are rejected (422).
      for (const bad of [
        { run: { run_id: "r1", pipeline_id: "" } },
        { run: { run_id: "r1", pipeline_id: "   " } },
        { run: null },
        { run: { run_id: "r1", pipeline_id: "p1", automation: { next_attempt_at: Number.NaN } } },
        { run: { run_id: "r1", pipeline_id: "p1", automation: { next_attempt_at: 0 } } },
      ]) {
        expect(() =>
          records.archive("run", "room", "r1", bad, "2026-12-02T00:00:00Z"),
        ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_INVALID", status: 422 }));
      }

      // Foreign pipeline_id conflicts with the stored run index (409).
      expect(() =>
        records.archive(
          "run",
          "room",
          "r1",
          { run: { run_id: "r1", pipeline_id: "p2" } },
          "2026-12-02T00:00:00Z",
        ),
      ).toThrow(expect.objectContaining({ code: "CREATOR_RECORD_SCOPE_CONFLICT", status: 409 }));

      // Original live run and pipeline history remain intact after all rejections.
      const historyBefore = records.history<typeof original>("room", "p1", {});
      expect(historyBefore.runs.map(({ run }) => run.pipeline_id)).toEqual(["p1"]);

      // Archiving with matching run_id and pipeline_id succeeds and stays readable in history.
      records.archive("run", "room", "r1", original, "2026-12-02T00:00:00Z");
      const historyAfter = records.history<typeof original>("room", "p1", {});
      expect(historyAfter.runs.map(({ run }) => run.pipeline_id)).toEqual(["p1"]);
    } finally {
      db.close();
    }
  });

  it("rejects zero and non-positive now timestamps in pruneReviews()", () => {
    const { db, sql } = makeDb();
    try {
      const records = new CreatorPipelineRecords(sql, scope, 1024);
      for (const badNow of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
        expect(() => records.pruneReviews("room-1", badNow)).toThrow(
          expect.objectContaining({ code: "CREATOR_RETENTION_INVALID", status: 422 }),
        );
      }
    } finally {
      db.close();
    }
  });

});
