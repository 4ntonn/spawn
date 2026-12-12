import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
// @ts-expect-error -- untyped ESM helper module
import { ResearchFileHandoff, existingResearchFiles } from "../src/core/research-file-handoff.mjs";
import * as wire from "../src/core/research-exchange.mjs";

const sha256 = (s: string) => "sha256:" + createHash("sha256").update(s).digest("hex");
const rawSha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE external_artifact_retention (upload_id TEXT PRIMARY KEY, submission_hash TEXT NOT NULL)");
  const sql = { exec: (q: string, ...p: unknown[]) => db.prepare(q).all(...(p as never[])) };
  return { db, sql };
}

function makeInspectFixture() {
  const { db, sql } = makeDb();
  const payloadHash = rawSha256("hello-world\n");
  const descriptor = {
    name: "report.txt",
    media_type: "text/plain",
    sha256: payloadHash,
    size_bytes: 12,
  };
  const manifest = {
    version: 1,
    provenance_kind: "external_executor",
    job_id: "job-1",
    installation_id: "inst-1",
    grant_epoch: 1,
    lease_generation: 1,
    artifacts: [{ upload_id: "u-1", descriptor }],
  };
  const mHash = sha256(wire.canonicalJson(manifest)).slice(7);
  db.prepare("INSERT INTO external_artifact_retention(upload_id, submission_hash) VALUES (?, ?)").run("u-1", mHash);

  const files = existingResearchFiles(
    sql,
    {
      read: (jobId: string) =>
        jobId === "job-1"
          ? {
              kind: "owner_assignment",
              assignment_id: "job-1",
              state: "submitted",
              owner_id: "owner-a",
              project_id: "proj-a",
              room_id: "room-a",
              installation_id: "inst-1",
              bot_id: "agent-1",
              grant_epoch: 1,
              lease_generation: 1,
              submission: { manifest_hash: mHash, manifest },
            }
          : null,
    },
    {
      read: (uploadId: string) =>
        uploadId === "u-1"
          ? {
              upload_id: "u-1",
              state: "verified",
              purged: false,
              job_id: "job-1",
              installation_id: "inst-1",
              grant_epoch: 1,
              lease_generation: 1,
              descriptor,
            }
          : null,
    },
    {},
    wire,
    sha256,
  );

  const selection = { job_id: "job-1", upload_id: "u-1" };
  const source = {
    kind: "file",
    manifest_ref: "m-1",
    manifest_sha256: "sha256:" + mHash,
    artifact_ref: "u-1",
    sha256: "sha256:" + payloadHash,
    size_bytes: 12,
  };
  const author = {
    owner_id: "owner-a",
    project_id: "proj-a",
    room_id: "room-a",
    installation_id: "inst-1",
    agent_id: "agent-1",
    installation_epoch: 1,
  };

  return { db, sql, files, selection, source, author };
}

describe("research-file-handoff hostile proxy, getter, and single-read guards", () => {
  it("normalizes revoked proxies and throwing getters on selection, source, and author to RESEARCH_FILE_SOURCE", () => {
    const { db, files, selection, source, author } = makeInspectFixture();
    try {
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      expect(() => files.inspect(revocable.proxy, source, author)).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => files.inspect(selection, revocable.proxy, author)).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => files.inspect(selection, source, revocable.proxy)).toThrow("RESEARCH_FILE_SOURCE");

      const throwingSelection = Object.defineProperty({ ...selection }, "job_id", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });
      const throwingSource = Object.defineProperty({ ...source }, "manifest_sha256", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });
      const throwingAuthor = Object.defineProperty({ ...author }, "owner_id", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });

      expect(() => files.inspect(throwingSelection, source, author)).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => files.inspect(selection, throwingSource, author)).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => files.inspect(selection, source, throwingAuthor)).toThrow("RESEARCH_FILE_SOURCE");
    } finally {
      db.close();
    }
  });

  it("reads selection.job_id and selection.upload_id exactly once in inspect()", () => {
    const { db, files, source, author } = makeInspectFixture();
    try {
      let jobReads = 0;
      let uploadReads = 0;
      const singleReadSelection = {
        get job_id() {
          jobReads += 1;
          return jobReads === 1 ? "job-1" : "job-other";
        },
        get upload_id() {
          uploadReads += 1;
          return uploadReads === 1 ? "u-1" : "u-other";
        },
      };

      const pin = files.inspect(singleReadSelection, source, author);
      expect(pin.job_id).toBe("job-1");
      expect(pin.upload_id).toBe("u-1");
      expect(jobReads).toBe(1);
      expect(uploadReads).toBe(1);
    } finally {
      db.close();
    }
  });

  it("normalizes revoked proxy packet, throwing packet getters, and revoked proxy envelope in register() to RESEARCH_FILE_SOURCE", () => {
    const { db, sql } = makeDb();
    try {
      const handoff = new ResearchFileHandoff(
        sql,
        (fn: () => unknown) => fn(),
        "ns-1",
        wire,
        sha256,
        { inspect: () => ({ descriptor: {} }) },
        {},
      );
      const revocable = Proxy.revocable({}, {});
      revocable.revoke();

      expect(() => handoff.register(revocable.proxy, {})).toThrow("RESEARCH_FILE_SOURCE");
      expect(() => handoff.register({ envelope: revocable.proxy, envelope_sha256: sha256("x") }, {})).toThrow(
        "RESEARCH_FILE_SOURCE",
      );

      const throwingPacket = Object.defineProperty({}, "envelope", {
        enumerable: true,
        get() {
          throw revocable.proxy;
        },
      });
      expect(() => handoff.register(throwingPacket, {})).toThrow("RESEARCH_FILE_SOURCE");
    } finally {
      db.close();
    }
  });
});
