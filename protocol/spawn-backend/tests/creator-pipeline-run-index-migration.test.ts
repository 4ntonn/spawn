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

describe("creator-pipeline-records run-index-v1 migration", () => {
  it("fails closed with CREATOR_RECORD_CORRUPT on corrupt legacy run rows without partial state", () => {
    const cases: Array<{ label: string; body: string; bodyHash: string }> = [
      { label: "malformed JSON", body: "{corrupt", bodyHash: "sha256:0" },
      {
        label: "missing pipeline_id",
        body: JSON.stringify({ run: {} }),
        bodyHash: hash({ run: {} }),
      },
      {
        label: "body hash mismatch",
        body: JSON.stringify({ run: { pipeline_id: "pipe-1" } }),
        bodyHash: "sha256:bad",
      },
    ];

    for (const c of cases) {
      const { db, sql } = makeDb();
      try {
        db.exec(
          "CREATE TABLE creator_records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,PRIMARY KEY(kind,id))",
        );
        const goodBody = { run: { pipeline_id: "pipe-ok" } };
        db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
          "run",
          "good-1",
          scope.owner_id,
          scope.project_id,
          "room-1",
          JSON.stringify(goodBody),
          hash(goodBody),
        );
        db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
          "run",
          "bad-1",
          scope.owner_id,
          scope.project_id,
          "room-1",
          c.body,
          c.bodyHash,
        );

        let caught: unknown;
        try {
          new CreatorPipelineRecords(sql, scope);
        } catch (err) {
          caught = err;
        }
        expect(caught, c.label).toBeInstanceOf(DomainError);
        expect((caught as DomainError).code, c.label).toBe("CREATOR_RECORD_CORRUPT");
        expect((caught as DomainError).status, c.label).toBe(500);
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM creator_run_index").get() as { n: number },
        ).toEqual({ n: 0 });
        expect(
          db.prepare("SELECT COUNT(*) AS n FROM creator_storage_migrations WHERE name='run-index-v1'").get() as { n: number },
        ).toEqual({ n: 0 });
      } finally {
        db.close();
      }
    }
  });

  it("migrates valid legacy run rows cleanly into creator_run_index", () => {
    const { db, sql } = makeDb();
    try {
      db.exec(
        "CREATE TABLE creator_records(kind TEXT NOT NULL,id TEXT NOT NULL,owner TEXT NOT NULL,project TEXT NOT NULL,room TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,PRIMARY KEY(kind,id))",
      );
      const goodBody = { run: { pipeline_id: "pipe-ok" } };
      db.prepare("INSERT INTO creator_records VALUES(?,?,?,?,?,?,?)").run(
        "run",
        "good-1",
        scope.owner_id,
        scope.project_id,
        "room-1",
        JSON.stringify(goodBody),
        hash(goodBody),
      );
      new CreatorPipelineRecords(sql, scope);
      expect(
        db.prepare("SELECT run_id,pipeline FROM creator_run_index").all(),
      ).toEqual([{ run_id: "good-1", pipeline: "pipe-ok" }]);
      expect(
        db.prepare("SELECT COUNT(*) AS n FROM creator_storage_migrations WHERE name='run-index-v1'").get() as { n: number },
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  });
});
