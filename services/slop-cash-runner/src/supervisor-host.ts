import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  constants, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
} from "node:fs";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import {
  closed, parseRunnerJobManifest, runnerAssert as check, runnerHashString,
  runnerManifestBody, type RunnerJobManifest,
} from "./runner-contracts.ts";
import { parseRunnerResourceProfile } from "./runner-resources.ts";
import type { PreparedSourceBytes } from "./prepared-source.ts";
import type { RunnerQualification } from "./runner-service.ts";
import { verifyPreparedSource } from "./source-materializer.ts";
import {
  SUPERVISOR_EXECUTION_PROTOCOL, parseSupervisorObservation,
  supervisorByteHash, supervisorHash, supervisorScope, supervisorToken,
  type SupervisorArtifact, type SupervisorObservation, type SupervisorTombstone,
} from "./supervisor-protocol.ts";
import type {
  SupervisorDispatch, SupervisorExecutionOriginal, SupervisorExecutor, SupervisorExecutorObservation,
} from "./supervisor-host-contract.ts";

type Phase = "preparing" | "dispatch_claimed" | "terminal" | "cancelled_before_start";
type Row = {
  job_key: string;
  account: string;
  job_id: string;
  effect_key: string;
  manifest: string;
  runtime_id: string | null;
  phase: Phase;
  cancellation: string | null;
  observation: string | null;
  observation_hash: string | null;
};
export type SupervisorHostResult =
  | { status: "observed"; value: SupervisorObservation }
  | { status: "absent"; value: null }
  | { status: "cancelled_before_start"; value: SupervisorTombstone };
export interface SupervisorHost {
  readonly hostIdentityHash: string;
  submit(
    manifest: RunnerJobManifest, source: PreparedSourceBytes,
    qualification: unknown, signal: AbortSignal,
  ): Promise<SupervisorHostResult>;
  inspect(manifest: RunnerJobManifest, signal: AbortSignal): Promise<SupervisorHostResult>;
  cancel(manifest: RunnerJobManifest, signal: AbortSignal): Promise<SupervisorTombstone>;
  usage(manifest: RunnerJobManifest, signal: AbortSignal): Promise<{
    status: "unknown"; value: null;
  }>;
  artifact(manifest: RunnerJobManifest, input: unknown, signal: AbortSignal): Promise<
    SupervisorArtifact & { runtime_id: string; base64: string }
  >;
  close(): void;
}
export interface SupervisorHostOptions<Prepared> {
  stateDirectory: string;
  hostIdentityHash: string;
  executor: SupervisorExecutor<Prepared>;
  installedQualification: RunnerQualification | null;
  verifyInstalledQualification?(qualification: RunnerQualification): Promise<boolean>;
  authorize(manifest: RunnerJobManifest, action: "submit" | "inspect" | "cancel" | "usage" | "artifact"): Promise<void>;
  freshEnabled(): boolean;
  allowInjectedTest?: boolean;
  now?: () => number;
  maxOriginals?: number;
  maxDatabasePages?: number;
}
const PREFIX = "SLOP_CASH_SUPERVISOR_HOST_";
const APP_ID = 0x53534832;
const SCHEMA = [
  "CREATE TABLE host_identity (id INTEGER PRIMARY KEY CHECK(id=1), host TEXT NOT NULL) STRICT",
  "CREATE TABLE originals (job_key TEXT PRIMARY KEY, account TEXT NOT NULL, job_id TEXT NOT NULL, effect_key TEXT NOT NULL UNIQUE, manifest TEXT NOT NULL, runtime_id TEXT UNIQUE, phase TEXT NOT NULL, cancellation TEXT, observation TEXT, observation_hash TEXT, UNIQUE(account,job_id)) STRICT",
  "CREATE TABLE artifacts (runtime_id TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL UNIQUE, hash TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(runtime_id,kind)) STRICT",
];
function limit(value: number, maximum: number): number {
  check(Number.isSafeInteger(value) && value > 0 && value <= maximum, PREFIX + "CONFIG");
  return value;
}
function safeAncestors(directory: string) {
  for (let path = directory;; path = dirname(path)) {
    const stat = lstatSync(path);
    check(stat.isDirectory() && !stat.isSymbolicLink() &&
      (stat.uid === 0 || stat.uid === process.getuid?.()) &&
      (stat.mode & 0o022) === 0, PREFIX + "PATH");
    if (path === parse(path).root) break;
  }
}
function safeState(directory: string) {
  const stat = lstatSync(directory);
  check(stat.isDirectory() && !stat.isSymbolicLink() &&
    stat.uid === process.getuid?.() && (stat.mode & 0o7777) === 0o700,
  PREFIX + "PATH");
  for (const name of readdirSync(directory)) {
    check(name === "host.sqlite" || name === "host.sqlite-journal", PREFIX + "PATH");
    const file = lstatSync(join(directory, name));
    check(file.isFile() && !file.isSymbolicLink() && file.nlink === 1 &&
      file.uid === process.getuid?.() && (file.mode & 0o7777) === 0o600,
    PREFIX + "PATH");
  }
}
function terminal(state: string) {
  return state === "succeeded" || state === "failed" || state === "cancelled";
}

export function openSupervisorHost<Prepared>(
  options: SupervisorHostOptions<Prepared>,
): SupervisorHost {
  const host = runnerHashString(options.hostIdentityHash);
  check(process.platform === "linux", PREFIX + "PLATFORM");
  const now = options.now ?? Date.now;
  const maximumOriginals = limit(options.maxOriginals ?? 1024, 100_000);
  const maximumPages = limit(options.maxDatabasePages ?? 65_536, 262_144);
  const qualification = options.installedQualification
    ? structuredClone(options.installedQualification) : null;
  check(isAbsolute(options.stateDirectory) &&
    resolve(options.stateDirectory) === options.stateDirectory, PREFIX + "PATH");
  safeAncestors(dirname(options.stateDirectory));
  try { mkdirSync(options.stateDirectory, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  safeState(options.stateDirectory);
  const path = join(options.stateDirectory, "host.sqlite");
  let created = false;
  try {
    const fd = openSync(path, constants.O_CREAT | constants.O_EXCL |
      constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  safeState(options.stateDirectory);
  check(created || lstatSync(path).size >= 100, PREFIX + "SCHEMA");
  const directoryFd = openSync(options.stateDirectory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  let db: DatabaseSync;
  try {
    db = new DatabaseSync("/proc/self/fd/" + directoryFd + "/host.sqlite", {
      enableDoubleQuotedStringLiterals: false, allowExtension: false,
    });
  } catch (error) {
    closeSync(directoryFd);
    throw error;
  }
  function scalar(sql: string) { return Object.values(db.prepare(sql).get()!)[0]; }
  try {
    db.exec("PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=EXTRA; PRAGMA temp_store=MEMORY; BEGIN EXCLUSIVE");
    check(scalar("PRAGMA journal_mode") === "delete" &&
      scalar("PRAGMA locking_mode") === "exclusive" &&
      scalar("PRAGMA synchronous") === 3 && scalar("PRAGMA page_size") === 4096,
    PREFIX + "STORAGE");
    if (created) {
      db.exec(SCHEMA.join(";") + "; PRAGMA application_id=" + APP_ID + "; PRAGMA user_version=1");
      db.prepare("INSERT INTO host_identity(id,host) VALUES(1,?)").run(host);
    }
    check(scalar("PRAGMA application_id") === APP_ID && scalar("PRAGMA user_version") === 1,
      PREFIX + "SCHEMA");
    const schema = db.prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name").all();
    check(canonical(schema.map((row) => row.sql).sort()) === canonical([...SCHEMA].sort()), PREFIX + "SCHEMA");
    const identity = db.prepare("SELECT id,host FROM host_identity").all();
    check(identity.length === 1 && identity[0].id === 1 && identity[0].host === host,
      PREFIX + "IDENTITY");
    check(scalar("PRAGMA integrity_check") === "ok", PREFIX + "CORRUPT");
    check(Number(scalar("SELECT count(*) FROM originals")) <= maximumOriginals &&
      Number(scalar("PRAGMA page_count")) <= maximumPages &&
      Number(scalar("PRAGMA max_page_count=" + maximumPages)) === maximumPages,
    PREFIX + "CAPACITY");
    db.exec("COMMIT");
    fsyncSync(directoryFd);
  } catch (error) {
    db.close();
    closeSync(directoryFd);
    throw error;
  }
  let closedHost = false;
  const lifetime = new AbortController();
  const preparations = new Map<string, AbortController>();
  function active(signal?: AbortSignal) {
    check(!closedHost, PREFIX + "CLOSED");
    signal?.throwIfAborted();
  }
  function transaction<T>(work: () => T): T {
    active();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function manifest(raw: RunnerJobManifest) {
    active();
    const value = parseRunnerJobManifest(raw);
    check(value.manifest_hash === supervisorHash(runnerManifestBody(value)), PREFIX + "MANIFEST");
    return value;
  }
  function original(value: RunnerJobManifest): Row | undefined {
    active();
    const scope = supervisorScope(value, host);
    const rows = db.prepare("SELECT * FROM originals WHERE job_key=? OR (account=? AND job_id=?) OR effect_key=?")
      .all(scope.job_key, scope.account_identity_hash, value.job_id, scope.effect_key) as Row[];
    check(rows.length <= 1 && rows.every((row) => row.job_key === scope.job_key &&
      row.account === scope.account_identity_hash && row.job_id === value.job_id &&
      row.effect_key === scope.effect_key && row.manifest === canonical(value)),
    PREFIX + "ORIGINAL_CONFLICT");
    const row = rows[0];
    if (row) {
      check(["preparing", "dispatch_claimed", "terminal", "cancelled_before_start"].includes(row.phase) &&
        (row.runtime_id !== null || row.phase === "cancelled_before_start") &&
        (row.observation === null) === (row.observation_hash === null), PREFIX + "CORRUPT");
      if (row.runtime_id !== null) supervisorToken(row.runtime_id);
      if (row.cancellation !== null) supervisorToken(row.cancellation);
    }
    return row;
  }
  function claim(value: RunnerJobManifest, cancelled: boolean): Row {
    return transaction(() => {
      const prior = original(value);
      if (prior) return prior;
      check(Number(scalar("SELECT count(*) FROM originals")) < maximumOriginals, PREFIX + "CAPACITY");
      const scope = supervisorScope(value, host);
      db.prepare("INSERT INTO originals(job_key,account,job_id,effect_key,manifest,runtime_id,phase,cancellation) VALUES(?,?,?,?,?,?,?,?)")
        .run(scope.job_key, scope.account_identity_hash, value.job_id, scope.effect_key,
          canonical(value), cancelled ? null : randomUUID(),
          cancelled ? "cancelled_before_start" : "preparing", cancelled ? randomUUID() : null);
      return original(value)!;
    });
  }
  function tombstone(row: Row): SupervisorTombstone {
    check(row.cancellation !== null, PREFIX + "CANCELLATION");
    return { tombstone_id: row.cancellation, durable: true,
      prevents_late_submit: true, runtime_id: row.runtime_id };
  }
  function saved(value: RunnerJobManifest, row: Row): SupervisorHostResult {
    if (row.phase === "cancelled_before_start")
      return { status: "cancelled_before_start", value: tombstone(row) };
    check(row.runtime_id !== null, PREFIX + "CORRUPT");
    if (!row.observation) return { status: "observed", value: {
      runtime_id: row.runtime_id, state: "submitted", output: null, logs: null, termination: null,
    } };
    const observation = parseSupervisorObservation(JSON.parse(row.observation), value, SUPERVISOR_EXECUTION_PROTOCOL);
    check(canonical(observation) === row.observation &&
      supervisorHash(observation) === row.observation_hash &&
      observation.runtime_id === row.runtime_id &&
      terminal(observation.state) === (row.phase === "terminal"), PREFIX + "CORRUPT");
    return { status: "observed", value: observation };
  }
  function accept(value: RunnerJobManifest, observed: SupervisorExecutorObservation | null): SupervisorHostResult {
    const row = original(value)!;
    if (!observed || row.phase === "cancelled_before_start") return saved(value, row);
    const raw = closed(observed, ["runtime_id", "state", "output", "logs", "termination"]);
    check(raw.runtime_id === row.runtime_id && row.phase !== "preparing", PREFIX + "EXECUTOR");
    const artifacts: { kind: string; token: string; hash: string; bytes: Buffer }[] = [];
    function artifact(kind: "output" | "logs", maximum: number): SupervisorArtifact | null {
      const bytes = raw[kind];
      if (bytes === null) return null;
      check(terminal(String(raw.state)) && bytes instanceof Uint8Array &&
        bytes.length <= maximum, PREFIX + "ARTIFACT");
      const copy = Buffer.from(bytes);
      const hash = supervisorByteHash(copy);
      const token = supervisorHash({ runtime_id: row.runtime_id, kind, hash }).slice(7);
      artifacts.push({ kind, token, hash, bytes: copy });
      return { token, hash, bytes: copy.length };
    }
    const observation = parseSupervisorObservation({
      runtime_id: raw.runtime_id, state: raw.state,
      output: artifact("output", value.output.max_output_bytes),
      logs: artifact("logs", value.output.max_log_bytes), termination: raw.termination,
    }, value, SUPERVISOR_EXECUTION_PROTOCOL);
    if (row.phase === "terminal") {
      check(row.observation === canonical(observation), PREFIX + "RESULT_CONFLICT");
      return saved(value, row);
    }
    const prior = saved(value, row);
    if (prior.status === "observed" && prior.value.state === "running" && observation.state === "submitted")
      return prior;
    transaction(() => {
      for (const artifact of artifacts)
        db.prepare("INSERT INTO artifacts(runtime_id,kind,token,hash,bytes) VALUES(?,?,?,?,?)")
          .run(row.runtime_id, artifact.kind, artifact.token, artifact.hash, artifact.bytes);
      db.prepare("UPDATE originals SET phase=?,observation=?,observation_hash=? WHERE job_key=?")
        .run(terminal(observation.state) ? "terminal" : "dispatch_claimed",
          canonical(observation), supervisorHash(observation), row.job_key);
    });
    return saved(value, original(value)!);
  }
  function executionOriginal(value: RunnerJobManifest, row: Row): SupervisorExecutionOriginal {
    check(row.runtime_id !== null, PREFIX + "CORRUPT");
    return { manifest: structuredClone(value), runtime_id: row.runtime_id };
  }
  function fresh(value: RunnerJobManifest, signal: AbortSignal) {
    active(signal);
    check(options.freshEnabled() && qualification &&
      now() < value.lease.dispatch_deadline_ms && qualification.valid_until_ms > now() &&
      qualification.resource_profile.expires_at > now(), PREFIX + "UNQUALIFIED");
  }
  async function qualified(value: RunnerJobManifest, supplied: unknown, signal: AbortSignal) {
    fresh(value, signal);
    check(qualification && canonical(supplied) === canonical(qualification) &&
      qualification.public_internet === false && qualification.outbound_intercepts === false,
    PREFIX + "UNQUALIFIED");
    const q = qualification;
    const { qualification_hash, ...body } = q;
    const { qualification_hash: expected, ...execution } = value.execution;
    const profile = parseRunnerResourceProfile(q.resource_profile);
    check(q.qualification_hash === supervisorHash(body) && qualification_hash === expected &&
      canonical(execution) === canonical(q.execution) &&
      q.account_identity_hash === value.authorization.account_identity_hash &&
      q.pricing_identity_hash === value.authorization.pricing_identity_hash &&
      q.output_schema_hash === value.output.schema_hash &&
      profile.account_identity_hash === q.account_identity_hash &&
      profile.toolchain_hash === value.execution.toolchain_hash &&
      profile.image_digest === value.execution.image_digest &&
      profile.dependency_manifest_hash === value.execution.dependency_manifest_hash &&
      supervisorHash(profile) === value.execution.resource_profile_hash &&
      supervisorHash(profile.price) === q.pricing_identity_hash &&
      value.output.max_output_bytes <= profile.max_output_bytes &&
      value.output.max_log_bytes <= profile.max_log_bytes &&
      profile.qualification === (q.kind === "injected_test" ? "synthetic_test" : "production_e02"),
    PREFIX + "QUALIFICATION_MISMATCH");
    check(q.kind === "injected_test" ? options.allowInjectedTest === true :
      q.kind === "production" && options.verifyInstalledQualification &&
      await options.verifyInstalledQualification(structuredClone(q)), PREFIX + "UNQUALIFIED");
    fresh(value, signal);
    return structuredClone(q);
  }
  async function inspectOriginal(value: RunnerJobManifest, signal: AbortSignal) {
    const row = original(value);
    if (!row) return { status: "absent", value: null } as const;
    if (row.phase !== "dispatch_claimed") return saved(value, row);
    const observed = await options.executor.inspect(executionOriginal(value, row), signal);
    active(signal);
    return accept(value, observed);
  }
  return {
    hostIdentityHash: host,
    async submit(raw, source, supplied, callerSignal) {
      const value = manifest(raw);
      active(callerSignal);
      await options.authorize(structuredClone(value), "submit");
      active(callerSignal);
      if (original(value)) return inspectOriginal(value, callerSignal);
      const q = await qualified(value, supplied, callerSignal);
      active(callerSignal);
      if (original(value)) return inspectOriginal(value, callerSignal);
      const row = claim(value, false);
      const cancellation = new AbortController();
      preparations.set(row.job_key, cancellation);
      const signal = AbortSignal.any([callerSignal, lifetime.signal, cancellation.signal]);
      let disposable: { value: Prepared } | null = null;
      try {
        const verified = verifyPreparedSource(value, source);
        active(signal);
        const prepared = await options.executor.prepare(executionOriginal(value, row), verified, q, signal);
        disposable = { value: prepared };
        active();
        const afterPreparation = original(value)!;
        if (afterPreparation.phase === "cancelled_before_start") return saved(value, afterPreparation);
        active(signal);
        await qualified(value, supplied, signal);
        await options.authorize(structuredClone(value), "submit");
        const current = original(value)!;
        if (current.phase === "cancelled_before_start") return saved(value, current);
        fresh(value, signal);
        check(current.phase === "preparing", PREFIX + "STATE");
        db.prepare("UPDATE originals SET phase='dispatch_claimed' WHERE job_key=?").run(row.job_key);
        let dispatchOpen = true, dispatchUsed = false, launched = false;
        const dispatch: SupervisorDispatch = async (launch) => {
          check(dispatchOpen && !dispatchUsed && typeof launch === "function", PREFIX + "DISPATCH");
          dispatchUsed = true;
          await qualified(value, supplied, signal);
          await options.authorize(structuredClone(value), "submit");
          fresh(value, signal);
          const admitted = original(value)!;
          check(dispatchOpen && admitted.phase === "dispatch_claimed" &&
            admitted.cancellation === null && admitted.runtime_id === row.runtime_id,
          PREFIX + "DISPATCH");
          launched = true;
          return launch();
        };
        try {
          const observed = await options.executor.start(executionOriginal(value, row), prepared, signal, dispatch);
          check(observed === null || launched, PREFIX + "DISPATCH");
          active();
          return accept(value, observed);
        } finally { dispatchOpen = false; }
      } finally {
        try { if (disposable) await options.executor.discard?.(disposable.value); }
        finally { preparations.delete(row.job_key); }
      }
    },
    async inspect(raw, signal) {
      const value = manifest(raw);
      await options.authorize(structuredClone(value), "inspect");
      active(signal);
      return inspectOriginal(value, signal);
    },
    async cancel(raw, signal) {
      const value = manifest(raw);
      await options.authorize(structuredClone(value), "cancel");
      active(signal);
      const before = original(value) ?? claim(value, true);
      transaction(() => {
        if (before.cancellation === null)
          db.prepare("UPDATE originals SET cancellation=?,phase=? WHERE job_key=?")
            .run(randomUUID(), before.phase === "preparing" ? "cancelled_before_start" : before.phase,
              before.job_key);
      });
      preparations.get(before.job_key)?.abort();
      const row = original(value)!;
      if (row.phase === "dispatch_claimed") {
        const observed = await options.executor.cancel(executionOriginal(value, row), signal);
        active(signal);
        accept(value, observed);
      }
      return tombstone(original(value)!);
    },
    async usage(raw, signal) {
      const value = manifest(raw);
      await options.authorize(structuredClone(value), "usage");
      active(signal);
      original(value);
      return { status: "unknown", value: null };
    },
    async artifact(raw, input, signal) {
      const value = manifest(raw);
      await options.authorize(structuredClone(value), "artifact");
      active(signal);
      const identity = closed(input, ["runtime_id", "token"]);
      supervisorToken(identity.runtime_id);
      const token = supervisorToken(identity.token);
      const row = original(value);
      check(row?.phase === "terminal" && row.runtime_id !== null &&
        row.runtime_id === identity.runtime_id, PREFIX + "ARTIFACT");
      const observation = saved(value, row);
      check(observation.status === "observed", PREFIX + "CORRUPT");
      const expected = [observation.value.output, observation.value.logs].find((item) => item?.token === identity.token);
      check(expected, PREFIX + "ARTIFACT");
      const record = db.prepare("SELECT hash,CASE WHEN length(bytes)=? THEN bytes END AS bytes FROM artifacts WHERE runtime_id=? AND token=?")
        .get(expected.bytes, row.runtime_id, token) as { hash: string; bytes: Uint8Array } | undefined;
      check(record && record.bytes instanceof Uint8Array && record.hash === expected.hash &&
        record.bytes.length === expected.bytes && supervisorByteHash(record.bytes) === expected.hash,
      PREFIX + "CORRUPT");
      return { runtime_id: row.runtime_id, ...expected, base64: Buffer.from(record.bytes).toString("base64") };
    },
    close() {
      if (closedHost) return;
      closedHost = true;
      lifetime.abort();
      db.close();
      closeSync(directoryFd);
    },
  };
}
