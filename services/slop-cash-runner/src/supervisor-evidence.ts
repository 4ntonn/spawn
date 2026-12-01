import { DatabaseSync } from "node:sqlite";
import {
  constants,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import { closed, runnerHashString } from "./runner-contracts.ts";
import {
  SUPERVISOR_PROTOCOL,
  SUPERVISOR_EXECUTION_PROTOCOL,
  supervisorHash,
  supervisorByteHash,
  supervisorToken,
  type SupervisorRequest,
  type SupervisorScope,
} from "./supervisor-protocol.ts";

/** Raw historical evidence; retention does not authenticate or accept a result. */
export interface SupervisorEvidenceRecord {
  request_hash: string;
  request: Omit<SupervisorRequest, "body">;
  response: string;
  evidence_hash: string;
}
export interface SupervisorEvidenceLimits {
  maxRecordBytes: number;
  maxTotalBytes: number;
  maxRecords: number;
  maxDatabasePages: number;
}
export interface SupervisorEvidenceMetadata {
  sequence: number;
  request_hash: string;
  evidence_hash: string;
  path: string;
  record_bytes: number;
}
export interface SupervisorEvidenceStore {
  /** Bound callback: safe to pass directly to createSupervisorRuntime. */
  retainEvidence(record: SupervisorEvidenceRecord): Promise<void>;
  read(
    scope: SupervisorScope,
    requestHash: string,
  ): SupervisorEvidenceRecord | null;
  list(
    scope: SupervisorScope,
    page: { after?: number; limit: number },
  ): { entries: SupervisorEvidenceMetadata[]; nextAfter: number | null };
  close(): void;
}
const PREFIX = "SLOP_CASH_SUPERVISOR_EVIDENCE_";
const APP_ID = 0x53534531;
const VERSION = 1;
const MAX_RECORD = 32 * 1024 * 1024;
const PAGE_BYTES = 4096;
const TABLES = [
  "CREATE TABLE evidence_limits (id INTEGER PRIMARY KEY CHECK (id = 1), max_record_bytes INTEGER NOT NULL, max_total_bytes INTEGER NOT NULL, max_records INTEGER NOT NULL, max_database_pages INTEGER NOT NULL) STRICT",
  "CREATE TABLE supervisor_evidence (sequence INTEGER PRIMARY KEY, request_hash TEXT NOT NULL UNIQUE, scope TEXT NOT NULL, record TEXT NOT NULL, record_hash TEXT NOT NULL, record_bytes INTEGER NOT NULL) STRICT",
  "CREATE INDEX evidence_scope ON supervisor_evidence (scope, sequence)",
];
const ROW_COLUMNS =
  "sequence, CASE WHEN length(request_hash)=71 THEN request_hash END AS request_hash, CASE WHEN length(CAST(scope AS BLOB))<=2048 THEN scope END AS scope, CASE WHEN length(CAST(record AS BLOB))<=? THEN record END AS record, CASE WHEN length(record_hash)=71 THEN record_hash END AS record_hash, record_bytes";
const recordHash = (text: string) => supervisorByteHash(Buffer.from(text));
const SCOPE_KEYS = [
  "host_identity_hash",
  "account_identity_hash",
  "pricing_identity_hash",
  "qualification_hash",
  "job_key",
  "effect_key",
  "manifest_hash",
];
const RECORD_KEYS = ["request_hash", "request", "response", "evidence_hash"];
const REQUEST_KEYS = [
  "version",
  "key_id",
  "nonce",
  "origin",
  "method",
  "path",
  "scope",
  "body_hash",
];
function fail(code: string): never {
  throw new Error(PREFIX + code);
}
function check(value: unknown, code: string): asserts value {
  if (!value) fail(code);
}
function mask(error: unknown): Error {
  if (
    error instanceof Error &&
    /^SLOP_CASH_SUPERVISOR_EVIDENCE_[A-Z_]+$/.test(error.message)
  )
    return error;
  const number = (error as { errcode?: number } | null)?.errcode;
  return new Error(
    PREFIX +
      (number === 5 || number === 6
        ? "LOCKED"
        : number === 13
          ? "CAPACITY"
          : "STORAGE"),
  );
}
function integer(value: unknown, maximum = Number.MAX_SAFE_INTEGER): number {
  check(
    Number.isSafeInteger(value) &&
      Number(value) > 0 &&
      Number(value) <= maximum,
    "CONFIG",
  );
  return Number(value);
}
function scopeText(raw: unknown): string {
  const value = closed(raw, SCOPE_KEYS);
  for (const key of SCOPE_KEYS) runnerHashString(value[key]);
  return canonical(value);
}
function requestMetadata(raw: unknown): Record<string, unknown> {
  const request = closed(raw, REQUEST_KEYS);
  check(
    (request.version === SUPERVISOR_PROTOCOL ||
      request.version === SUPERVISOR_EXECUTION_PROTOCOL) && request.method === "POST",
    "INVALID",
  );
  supervisorToken(request.key_id);
  check(
    typeof request.nonce === "string" && /^[a-f0-9]{64}$/.test(request.nonce),
    "INVALID",
  );
  check(
    typeof request.origin === "string" && request.origin.length <= 2048,
    "INVALID",
  );
  const url = new URL(request.origin);
  check(
    url.protocol === "https:" &&
      url.origin === request.origin &&
      !url.username &&
      !url.password,
    "INVALID",
  );
  check(
    typeof request.path === "string" &&
      /^\/v[12]\/isolated-runner\/(submit|inspect|cancel|usage|artifact)$/.test(
        request.path,
      ) && request.path.startsWith(
        request.version === SUPERVISOR_PROTOCOL ? "/v1/" : "/v2/",
      ),
    "INVALID",
  );
  scopeText(request.scope);
  runnerHashString(request.body_hash);
  return request;
}
function validateRecord(
  raw: unknown,
  maximum: number,
): { text: string; bytes: number; record: SupervisorEvidenceRecord } {
  try {
    const value = closed(raw, RECORD_KEYS);
    runnerHashString(value.request_hash);
    runnerHashString(value.evidence_hash);
    requestMetadata(value.request);
    check(
      typeof value.response === "string" &&
        Buffer.byteLength(value.response) <= maximum,
      "CAPACITY",
    );
    const text = canonical(value);
    const bytes = Buffer.byteLength(text);
    check(bytes <= maximum, "CAPACITY");
    // Required data properties can be non-enumerable and disappear in JSON.
    const stored = closed(JSON.parse(text), RECORD_KEYS);
    runnerHashString(stored.request_hash);
    runnerHashString(stored.evidence_hash);
    const storedRequest = requestMetadata(stored.request);
    const storedScope = scopeText(storedRequest.scope);
    check(typeof stored.response === "string", "INVALID");
    const envelope = closed(JSON.parse(stored.response), [
      "payload",
      "signature",
    ]);
    check(canonical(envelope) === stored.response, "INVALID");
    check(
      typeof envelope.signature === "string" &&
        /^[A-Za-z0-9+/]{86}==$/.test(envelope.signature) &&
        Buffer.from(envelope.signature, "base64").toString("base64") ===
          envelope.signature,
      "INVALID",
    );
    const reply = closed(envelope.payload, [
      "version",
      "key_id",
      "nonce",
      "request_hash",
      "scope",
      "result",
    ]);
    supervisorToken(reply.key_id);
    check(
      reply.version === storedRequest.version &&
        reply.nonce === storedRequest.nonce &&
        reply.request_hash === stored.request_hash &&
        scopeText(reply.scope) === storedScope,
      "INVALID",
    );
    check(supervisorHash(envelope) === stored.evidence_hash, "INVALID");
    // The body is intentionally absent: do not claim to reconstruct request_hash.
    return {
      text,
      bytes,
      record: stored as unknown as SupervisorEvidenceRecord,
    };
  } catch (error) {
    if (error instanceof Error && error.message === PREFIX + "CAPACITY")
      throw error;
    fail("INVALID");
  }
}
function safeDirectory(path: string): void {
  const stat = lstatSync(path);
  check(
    stat.isDirectory() &&
      !stat.isSymbolicLink() &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o7777) === 0o700,
    "PATH",
  );
}
function safeFile(path: string): number {
  const stat = lstatSync(path);
  check(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      (stat.mode & 0o7777) === 0o600,
    "PATH",
  );
  return stat.size;
}
/** Ancestors must be trusted by the installer; symlink traversal is refused. */
function ancestors(directory: string): void {
  let path = directory;
  for (;;) {
    const stat = lstatSync(path);
    check(stat.isDirectory() && !stat.isSymbolicLink(), "PATH");
    if (path === parse(path).root) break;
    path = dirname(path);
  }
}
function files(directory: string, path: string, maximumBytes: number): void {
  safeDirectory(directory);
  for (const name of readdirSync(directory)) {
    check(
      name === "evidence.sqlite" || name === "evidence.sqlite-journal",
      "PATH",
    );
    safeFile(join(directory, name));
  }
  check(safeFile(path) <= maximumBytes, "CAPACITY");
}
type Row = {
  sequence: number;
  request_hash: string;
  scope: string;
  record: string;
  record_hash: string;
  record_bytes: number;
};

/** Private local audit store. No network routes, eviction, or acceptance API. */
export function openSupervisorEvidenceStore(
  options: SupervisorEvidenceLimits & { directory: string },
): SupervisorEvidenceStore {
  const limits = {
    maxRecordBytes: integer(options.maxRecordBytes, MAX_RECORD),
    maxTotalBytes: integer(options.maxTotalBytes),
    maxRecords: integer(options.maxRecords, 0x7fffffff),
    maxDatabasePages: integer(options.maxDatabasePages, 0x7fffffff),
  };
  check(limits.maxRecordBytes <= limits.maxTotalBytes, "CONFIG");
  check(
    isAbsolute(options.directory) &&
      resolve(options.directory) === options.directory,
    "PATH",
  );
  const directory = options.directory;
  const path = join(directory, "evidence.sqlite");
  const maximumDatabaseBytes = limits.maxDatabasePages * PAGE_BYTES;
  let db: DatabaseSync | undefined;
  let directoryFd: number | undefined;
  let closedStore = false;
  try {
    ancestors(dirname(directory));
    try {
      mkdirSync(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    safeDirectory(directory);
    // Refuse unrelated/unsafe entries before creating even an empty DB.
    const names = readdirSync(directory);
    for (const name of names) {
      check(
        name === "evidence.sqlite" || name === "evidence.sqlite-journal",
        "PATH",
      );
      safeFile(join(directory, name));
    }
    check(names.includes("evidence.sqlite") || names.length === 0, "PATH");
    let created = false;
    try {
      // Only a new file is opened with fs. Closing an existing SQLite file via
      // fs can release another connection's process-wide POSIX locks.
      const fd = openSync(
        path,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_RDWR |
          constants.O_NOFOLLOW,
        0o600,
      );
      closeSync(fd);
      created = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    files(directory, path, maximumDatabaseBytes);
    check(created || lstatSync(path).size >= 100, "SCHEMA");
    directoryFd = openSync(
      directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    db = new DatabaseSync(path, {
      enableDoubleQuotedStringLiterals: false,
      allowExtension: false,
    });
    const connection = db;
    const scalar = (sql: string): number | string =>
      Object.values(connection.prepare(sql).get()!)[0] as number | string;
    connection.exec(
      "PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=EXTRA",
    );
    check(
      scalar("PRAGMA locking_mode") === "exclusive" &&
        scalar("PRAGMA synchronous") === 3 &&
        scalar("PRAGMA temp_store") === 2 &&
        scalar("PRAGMA journal_mode") === "delete" &&
        scalar("PRAGMA page_size") === PAGE_BYTES,
      "PRAGMA",
    );
    connection.exec("BEGIN EXCLUSIVE");
    if (created) {
      check(
        scalar("PRAGMA max_page_count=" + limits.maxDatabasePages) ===
          limits.maxDatabasePages,
        "CAPACITY",
      );
      connection.exec(
        TABLES.join(";") +
          ";PRAGMA application_id=" +
          APP_ID +
          ";PRAGMA user_version=" +
          VERSION,
      );
    } else {
      check(
        scalar("PRAGMA application_id") === APP_ID &&
          scalar("PRAGMA user_version") === VERSION,
        "SCHEMA",
      );
    }
    const schema = connection
      .prepare(
        "SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY name LIMIT 5",
      )
      .all();
    const expected = [
      {
        type: "table",
        name: "evidence_limits",
        tbl_name: "evidence_limits",
        sql: TABLES[0],
      },
      {
        type: "table",
        name: "supervisor_evidence",
        tbl_name: "supervisor_evidence",
        sql: TABLES[1],
      },
      {
        type: "index",
        name: "evidence_scope",
        tbl_name: "supervisor_evidence",
        sql: TABLES[2],
      },
      {
        type: "index",
        name: "sqlite_autoindex_supervisor_evidence_1",
        tbl_name: "supervisor_evidence",
        sql: null,
      },
    ].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    check(canonical(schema) === canonical(expected), "SCHEMA");
    check(scalar("PRAGMA integrity_check") === "ok", "CORRUPT");
    if (!created) {
      const stored = connection
        .prepare("SELECT * FROM evidence_limits LIMIT 2")
        .all();
      check(stored.length === 1 && stored[0].id === 1, "SCHEMA");
      const old = stored[0];
      integer(old.max_record_bytes, MAX_RECORD);
      integer(old.max_total_bytes);
      integer(old.max_records, 0x7fffffff);
      integer(old.max_database_pages, 0x7fffffff);
      check(
        Number(old.max_record_bytes) <= Number(old.max_total_bytes),
        "CORRUPT",
      );
      const usage = connection
        .prepare(
          "SELECT count(*) AS records, coalesce(sum(record_bytes),0) AS bytes, coalesce(max(record_bytes),0) AS largest FROM supervisor_evidence",
        )
        .get()!;
      check(
        Number(usage.records) <= Number(old.max_records) &&
          Number(usage.bytes) <= Number(old.max_total_bytes) &&
          Number(usage.largest) <= Number(old.max_record_bytes) &&
          Number(scalar("PRAGMA page_count")) <=
            Number(old.max_database_pages) &&
          lstatSync(path).size <= Number(old.max_database_pages) * PAGE_BYTES,
        "CORRUPT",
      );
      check(
        Number(usage.records) <= limits.maxRecords &&
          Number(usage.bytes) <= limits.maxTotalBytes &&
          Number(usage.largest) <= limits.maxRecordBytes,
        "CAPACITY",
      );
    }
    check(
      Number(scalar("PRAGMA page_count")) <= limits.maxDatabasePages &&
        scalar("PRAGMA max_page_count=" + limits.maxDatabasePages) ===
          limits.maxDatabasePages,
      "CAPACITY",
    );
    function decode(row: Row): SupervisorEvidenceRecord {
      try {
        check(
          Number.isSafeInteger(row.sequence) &&
            row.sequence > 0 &&
            typeof row.record === "string" &&
            Buffer.byteLength(row.record) === row.record_bytes &&
            row.record_bytes <= limits.maxRecordBytes &&
            recordHash(row.record) === row.record_hash,
          "CORRUPT",
        );
        const value = validateRecord(
          JSON.parse(row.record),
          limits.maxRecordBytes,
        );
        check(
          value.text === row.record &&
            value.bytes === row.record_bytes &&
            value.record.request_hash === row.request_hash &&
            scopeText(value.record.request.scope) === row.scope,
          "CORRUPT",
        );
        return value.record;
      } catch {
        fail("CORRUPT");
      }
    }
    // Bound each SQLite->JS allocation before walking records, never all().
    check(
      !connection
        .prepare(
          "SELECT 1 FROM supervisor_evidence WHERE record_bytes < 1 OR record_bytes > ? OR length(CAST(record AS BLOB)) != record_bytes LIMIT 1",
        )
        .get(limits.maxRecordBytes),
      "CORRUPT",
    );
    for (const row of connection
      .prepare(
        "SELECT " + ROW_COLUMNS + " FROM supervisor_evidence ORDER BY sequence",
      )
      .iterate(limits.maxRecordBytes))
      decode(row as Row);
    connection
      .prepare(
        "INSERT INTO evidence_limits VALUES(1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET max_record_bytes=excluded.max_record_bytes,max_total_bytes=excluded.max_total_bytes,max_records=excluded.max_records,max_database_pages=excluded.max_database_pages",
      )
      .run(
        limits.maxRecordBytes,
        limits.maxTotalBytes,
        limits.maxRecords,
        limits.maxDatabasePages,
      );
    connection.exec("COMMIT");
    files(directory, path, maximumDatabaseBytes);
    // EXTRA syncs rollback-journal deletion. Sync directory entries for a new DB
    // and its newly created directory before acknowledging any store creation.
    fsyncSync(directoryFd);
    if (created) {
      const parentFd = openSync(
        dirname(directory),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        fsyncSync(parentFd);
      } finally {
        closeSync(parentFd);
      }
    }
    closeSync(directoryFd);
    directoryFd = undefined;
    function active(): void {
      check(!closedStore, "CLOSED");
      files(directory, path, maximumDatabaseBytes);
    }
    return {
      async retainEvidence(raw) {
        try {
          active();
          const value = validateRecord(raw, limits.maxRecordBytes);
          connection.exec("BEGIN EXCLUSIVE");
          try {
            const previous = connection
              .prepare(
                "SELECT " +
                  ROW_COLUMNS +
                  " FROM supervisor_evidence WHERE request_hash=?",
              )
              .get(limits.maxRecordBytes, value.record.request_hash) as
              Row | undefined;
            if (previous) {
              decode(previous);
              check(previous.record === value.text, "CONFLICT");
            } else {
              const usage = connection
                .prepare(
                  "SELECT count(*) AS records, coalesce(sum(record_bytes),0) AS bytes FROM supervisor_evidence",
                )
                .get()!;
              check(
                Number(usage.records) < limits.maxRecords &&
                  Number(usage.bytes) <= limits.maxTotalBytes - value.bytes,
                "CAPACITY",
              );
              connection
                .prepare(
                  "INSERT INTO supervisor_evidence(request_hash,scope,record,record_hash,record_bytes) VALUES(?,?,?,?,?)",
                )
                .run(
                  value.record.request_hash,
                  scopeText(value.record.request.scope),
                  value.text,
                  recordHash(value.text),
                  value.bytes,
                );
            }
            connection.exec("COMMIT");
          } catch (error) {
            try {
              connection.exec("ROLLBACK");
            } catch {
              /* SQLite FULL may already roll back. */
            }
            throw error;
          }
          files(directory, path, maximumDatabaseBytes);
        } catch (error) {
          throw mask(error);
        }
      },
      read(scope, requestHash) {
        try {
          active();
          const scoped = scopeText(scope);
          runnerHashString(requestHash);
          const row = connection
            .prepare(
              "SELECT " +
                ROW_COLUMNS +
                " FROM supervisor_evidence WHERE request_hash=?",
            )
            .get(limits.maxRecordBytes, requestHash) as Row | undefined;
          if (!row) return null;
          const record = decode(row);
          check(row.scope === scoped, "SCOPE");
          return record;
        } catch (error) {
          throw mask(error);
        }
      },
      list(scope, page) {
        try {
          active();
          const scoped = scopeText(scope);
          const limit = integer(page.limit, 100);
          const after = page.after ?? 0;
          check(Number.isSafeInteger(after) && after >= 0, "CONFIG");
          const entries: SupervisorEvidenceMetadata[] = [];
          for (const row of connection
            .prepare(
              "SELECT " +
                ROW_COLUMNS +
                " FROM supervisor_evidence WHERE scope=? AND sequence>? ORDER BY sequence LIMIT ?",
            )
            .iterate(limits.maxRecordBytes, scoped, after, limit)) {
            const value = row as Row;
            const record = decode(value);
            entries.push({
              sequence: value.sequence,
              request_hash: record.request_hash,
              evidence_hash: record.evidence_hash,
              path: record.request.path,
              record_bytes: value.record_bytes,
            });
          }
          const last = entries.at(-1)?.sequence;
          const more =
            last !== undefined &&
            connection
              .prepare(
                "SELECT 1 FROM supervisor_evidence WHERE scope=? AND sequence>? LIMIT 1",
              )
              .get(scoped, last);
          return { entries, nextAfter: more ? last! : null };
        } catch (error) {
          throw mask(error);
        }
      },
      close() {
        if (!closedStore) {
          try {
            connection.close();
          } catch (error) {
            throw mask(error);
          }
          closedStore = true;
        }
      },
    };
  } catch (error) {
    try {
      db?.close();
    } catch {
      /* Preserve the original refusal. */
    }
    if (directoryFd !== undefined) closeSync(directoryFd);
    throw mask(error);
  }
}
