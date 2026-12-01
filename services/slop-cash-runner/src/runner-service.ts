import { DatabaseSync } from "node:sqlite";
import { mkdir, lstat, chmod } from "node:fs/promises";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { canonicalRepositoryData as canonical } from "./contracts.ts";
import {
  parseRunnerJobManifest,
  parseRunnerReceipt,
  runnerAssert,
  runnerHash,
  runnerManifestBody,
  runnerReceiptBody,
  type RunnerJobManifest,
  type RunnerReceipt,
  type RunnerPort,
  type RunnerState,
} from "./runner-contracts.ts";
import {
  parseRunnerResourceProfile,
  parseRunnerFinalUsage,
  runnerUsageCost,
  type RunnerResourceProfile,
  type RunnerFinalUsage,
  type RunnerFinalBill,
  type RunnerNoDispatchProof,
  type RunnerSettlementEvidence,
} from "./runner-resources.ts";
import type { PreparedSourceBytes } from "./prepared-source.ts";

export interface RunnerQualification {
  kind: "production" | "injected_test";
  qualification_hash: string;
  resource_profile: RunnerResourceProfile;
  execution: Omit<RunnerJobManifest["execution"], "qualification_hash">;
  account_identity_hash: string;
  pricing_identity_hash: string;
  output_schema_hash: string;
  valid_until_ms: number;
  /** Production evidence belongs to the installed host; DTOs cannot qualify. */
  evidence_hash: string;
  public_internet: false;
  outbound_intercepts: false;
}
export interface RuntimeObservation {
  job_id: string;
  manifest_hash: string;
  runtime_id: string;
  state: "submitted" | "running" | "succeeded" | "failed" | "cancelled";
  output: { reference: string; hash: string; bytes: number } | null;
  logs: { reference: string; hash: string; bytes: number } | null;
}
/** The installed runtime must atomically honor durable cancellation for job_id,
 * including cancellation arriving before a delayed submit. submit is called at
 * most once locally. inspect is never permission to call submit again. */
export interface PrivateRunnerRuntime {
  submit(
    manifest: RunnerJobManifest,
    source: PreparedSourceBytes,
    signal: AbortSignal,
    qualification: RunnerQualification,
  ): Promise<RuntimeObservation>;
  inspect(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<RuntimeObservation | null>;
  cancel(manifest: RunnerJobManifest, signal: AbortSignal): Promise<void>;
  /** Read immutable output by reference independently from observation metadata. */
  /** Authenticated complete original metering; absent means billing unknown. */
  readUsage?(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<RunnerFinalUsage | null>;
  readBytes(
    reference: string,
    maximum: number,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
}
type Row = {
  manifest: string;
  manifest_hash: string;
  dispatch_intent: number;
  cancelled: number;
  receipt: string | null;
};
const sha = (bytes: Uint8Array) =>
  "sha256:" + createHash("sha256").update(bytes).digest("hex");
export async function createPrivateRunnerService(options: {
  stateDirectory: string;
  runtime: PrivateRunnerRuntime;
  readPreparedSource(
    manifest: RunnerJobManifest,
    signal: AbortSignal,
  ): Promise<PreparedSourceBytes>;
  /** Checks actual host/Bank authority, lease and reservations; never DTO trust. */
  authorize(manifest: RunnerJobManifest): Promise<void>;
  freshEnabled(): boolean;
  qualification: RunnerQualification | null;
  /** Required for production. Verify retained qualification evidence, not labels. */
  verifyProductionQualification?: (
    qualification: RunnerQualification,
  ) => Promise<boolean>;
  allowInjectedTest?: boolean;
  now?: () => number;
}): Promise<
  RunnerPort & {
    close(): void;
    readFinalBill(
      manifest: RunnerJobManifest,
      signal: AbortSignal,
    ): Promise<RunnerSettlementEvidence>;
  }
> {
  const now = options.now ?? Date.now;
  await mkdir(options.stateDirectory, { recursive: true, mode: 0o700 });
  const directory = await lstat(options.stateDirectory);
  runnerAssert(
    directory.isDirectory() &&
      !directory.isSymbolicLink() &&
      directory.uid === process.getuid?.(),
    "SLOP_CASH_RUNNER_STATE_INVALID",
  );
  await chmod(options.stateDirectory, 0o700);
  const path = join(options.stateDirectory, "runner.sqlite");
  try {
    const stat = await lstat(path);
    runnerAssert(
      stat.isFile() && !stat.isSymbolicLink(),
      "SLOP_CASH_RUNNER_STATE_INVALID",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(
      "PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS runner_originals(job_id TEXT PRIMARY KEY,manifest_hash TEXT UNIQUE NOT NULL,manifest TEXT NOT NULL,dispatch_intent INTEGER NOT NULL DEFAULT 0,cancelled INTEGER NOT NULL DEFAULT 0,receipt TEXT); CREATE TABLE IF NOT EXISTS runner_billing(job_id TEXT PRIMARY KEY,profile TEXT NOT NULL,final_usage TEXT,final_bill TEXT); CREATE TABLE IF NOT EXISTS runner_no_dispatch(job_id TEXT PRIMARY KEY,proof TEXT NOT NULL); CREATE TABLE IF NOT EXISTS runner_runtime_ids(job_id TEXT PRIMARY KEY,runtime_id TEXT NOT NULL); CREATE TABLE IF NOT EXISTS runner_effects(effect_id TEXT PRIMARY KEY,job_id TEXT UNIQUE NOT NULL); COMMIT;",
    );
    await chmod(path, 0o600);
  } catch (error) {
    db.close();
    throw error;
  }
  const pending = new Map<string, Promise<RunnerReceipt>>();
  function original(manifest: RunnerJobManifest): Row | undefined {
    const row = db
      .prepare(
        "SELECT * FROM runner_originals WHERE job_id=? OR manifest_hash=?",
      )
      .get(manifest.job_id, manifest.manifest_hash) as Row | undefined;
    runnerAssert(
      !row || row.manifest === canonical(manifest),
      "SLOP_CASH_RUNNER_ORIGINAL_CONFLICT",
    );
    const effect = db
      .prepare("SELECT job_id FROM runner_effects WHERE effect_id=?")
      .get(manifest.authorization.effect_id) as { job_id: string } | undefined;
    runnerAssert(
      !effect || effect.job_id === manifest.job_id,
      "SLOP_CASH_RUNNER_EFFECT_CONFLICT",
    );
    return row;
  }
  function retainedReceipt(
    manifest: RunnerJobManifest,
    body: string,
  ): RunnerReceipt {
    const value = parseRunnerReceipt(JSON.parse(body));
    runnerAssert(
      value.job_id === manifest.job_id &&
        value.manifest_hash === manifest.manifest_hash &&
        value.receipt_hash ===
          sha(Buffer.from(canonical(runnerReceiptBody(value)))),
      "SLOP_CASH_RUNNER_RECEIPT_CORRUPT",
    );
    return value;
  }
  // A separate pin survives cancellation receipts, asynchronous metering, and
  // restart. Existing journals are seeded from their retained receipt/bill.
  function pinRuntime(
    manifest: RunnerJobManifest,
    runtimeId: string | null,
  ): string | null {
    const pinned = db
      .prepare("SELECT runtime_id FROM runner_runtime_ids WHERE job_id=?")
      .get(manifest.job_id) as { runtime_id: string } | undefined;
    const row = original(manifest);
    const priorReceipt = row?.receipt
      ? retainedReceipt(manifest, row.receipt)
      : null;
    const billed = db
      .prepare("SELECT final_bill FROM runner_billing WHERE job_id=?")
      .get(manifest.job_id) as { final_bill: string | null } | undefined;
    const priorBillId = billed?.final_bill
      ? (JSON.parse(billed.final_bill) as RunnerFinalBill).provider_request_id
      : null;
    const known =
      pinned?.runtime_id ?? priorReceipt?.runtime_id ?? priorBillId ?? null;
    runnerAssert(
      known === null || known === runtimeId,
      "SLOP_CASH_RUNNER_RUNTIME_ID_CONFLICT",
    );
    if (runtimeId !== null)
      db.prepare(
        "INSERT OR IGNORE INTO runner_runtime_ids(job_id,runtime_id) VALUES(?,?)",
      ).run(manifest.job_id, runtimeId);
    return runtimeId;
  }
  function knownRuntime(manifest: RunnerJobManifest): string | null {
    const pinned = db
      .prepare("SELECT runtime_id FROM runner_runtime_ids WHERE job_id=?")
      .get(manifest.job_id) as { runtime_id: string } | undefined;
    const row = original(manifest);
    return (
      pinned?.runtime_id ??
      (row?.receipt ? retainedReceipt(manifest, row.receipt).runtime_id : null)
    );
  }
  function terminalOriginal(manifest: RunnerJobManifest): RunnerReceipt | null {
    const row = original(manifest);
    const prior = row?.receipt ? retainedReceipt(manifest, row.receipt) : null;
    return !row?.cancelled &&
      prior &&
      ["succeeded", "failed", "cancelled"].includes(prior.state)
      ? prior
      : null;
  }
  // Synchronous durability fence: unresolved originals expire before network
  // inspection, including absence/errors. Completed retained history is final.
  function expireOriginal(manifest: RunnerJobManifest): boolean {
    const row = original(manifest);
    if (
      !row ||
      row.cancelled ||
      terminalOriginal(manifest) ||
      now() < manifest.lease.finish_deadline_ms
    )
      return false;
    db.prepare("UPDATE runner_originals SET cancelled=1 WHERE job_id=?").run(
      manifest.job_id,
    );
    receipt(manifest, "cancelled", { runtime_id: knownRuntime(manifest) });
    return true;
  }
  async function parse(raw: RunnerJobManifest) {
    const manifest = parseRunnerJobManifest(raw);
    runnerAssert(
      manifest.manifest_hash ===
        (await runnerHash(runnerManifestBody(manifest))),
      "SLOP_CASH_RUNNER_MANIFEST_HASH",
    );
    return manifest;
  }
  function insert(manifest: RunnerJobManifest, cancelled = false) {
    db.exec("BEGIN EXCLUSIVE");
    try {
      db.prepare(
        "INSERT INTO runner_originals(job_id,manifest_hash,manifest,cancelled) VALUES(?,?,?,?)",
      ).run(
        manifest.job_id,
        manifest.manifest_hash,
        canonical(manifest),
        Number(cancelled),
      );
      db.prepare(
        "INSERT INTO runner_effects(effect_id,job_id) VALUES(?,?)",
      ).run(manifest.authorization.effect_id, manifest.job_id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  function receipt(
    manifest: RunnerJobManifest,
    state: RunnerState,
    fields: Partial<RunnerReceipt> = {},
  ): RunnerReceipt {
    const cancelled = Boolean(original(manifest)?.cancelled);
    const body = {
      schema_version: "spawn.slop-cash.runner-receipt.v1" as const,
      job_id: manifest.job_id,
      manifest_hash: manifest.manifest_hash,
      state: cancelled ? ("cancelled" as const) : state,
      runtime_id: knownRuntime(manifest),
      output_hash: null,
      output_bytes: 0,
      log_hash: null,
      log_bytes: 0,
      observed_at_ms: now(),
      cancellation_requested: cancelled,
      late_result: false,
      ...fields,
    };
    // Cancellation wins even while output retrieval/hash awaits are in flight.
    body.state = cancelled ? "cancelled" : state;
    body.cancellation_requested = cancelled;
    // No awaits between identity/cancellation checks, hash and persistence.
    pinRuntime(manifest, body.runtime_id);
    const value = { ...body, receipt_hash: sha(Buffer.from(canonical(body))) };
    db.prepare("UPDATE runner_originals SET receipt=? WHERE job_id=?").run(
      canonical(value),
      manifest.job_id,
    );
    return value;
  }
  function zeroIntentCancellation(
    manifest: RunnerJobManifest,
    row: Row,
  ): RunnerReceipt {
    runnerAssert(
      row.cancelled && !row.dispatch_intent,
      "SLOP_CASH_RUNNER_CANCELLATION_REQUIRED",
    );
    if (row.receipt) {
      const prior = retainedReceipt(manifest, row.receipt);
      if (prior.state === "cancelled" && prior.cancellation_requested)
        return prior;
    }
    // The flag and receipt are separate durable writes. A crash between them
    // must not replay an older pending receipt over the authoritative tombstone.
    return receipt(manifest, "cancelled", {
      runtime_id: knownRuntime(manifest),
    });
  }
  async function observe(
    manifest: RunnerJobManifest,
    observation: RuntimeObservation | null,
    signal: AbortSignal,
  ): Promise<RunnerReceipt> {
    if (expireOriginal(manifest))
      await options.runtime.cancel(manifest, signal);
    const row = original(manifest)!;
    if (!observation) {
      if (row.receipt) return retainedReceipt(manifest, row.receipt);
      return receipt(manifest, row.dispatch_intent ? "submitted" : "pending");
    }
    runnerAssert(
      observation.job_id === manifest.job_id &&
        observation.manifest_hash === manifest.manifest_hash &&
        typeof observation.runtime_id === "string" &&
        observation.runtime_id.length > 0 &&
        observation.runtime_id.length <= 512 &&
        ["submitted", "running", "succeeded", "failed", "cancelled"].includes(
          observation.state,
        ),
      "SLOP_CASH_RUNNER_RUNTIME_MISMATCH",
    );
    pinRuntime(manifest, observation.runtime_id);
    const fields: Partial<RunnerReceipt> = {
      runtime_id: observation.runtime_id,
    };
    for (const [kind, item, maximum] of [
      ["output", observation.output, manifest.output.max_output_bytes],
      ["log", observation.logs, manifest.output.max_log_bytes],
    ] as const) {
      if (!item) continue;
      runnerAssert(
        Number.isSafeInteger(item.bytes) &&
          item.bytes >= 0 &&
          item.bytes <= maximum &&
          /^sha256:[a-f0-9]{64}$/.test(item.hash) &&
          typeof item.reference === "string" &&
          item.reference.length <= 512,
        "SLOP_CASH_RUNNER_OUTPUT_INVALID",
      );
      const bytes = await options.runtime.readBytes(
        item.reference,
        maximum,
        signal,
      );
      runnerAssert(
        bytes instanceof Uint8Array &&
          bytes.length === item.bytes &&
          bytes.length <= maximum &&
          sha(bytes) === item.hash,
        "SLOP_CASH_RUNNER_OUTPUT_MISMATCH",
      );
      if (kind === "output") {
        fields.output_hash = item.hash;
        fields.output_bytes = item.bytes;
      } else {
        fields.log_hash = item.hash;
        fields.log_bytes = item.bytes;
      }
    }
    runnerAssert(
      observation.state !== "succeeded" || fields.output_hash,
      "SLOP_CASH_RUNNER_OUTPUT_REQUIRED",
    );
    if (expireOriginal(manifest))
      await options.runtime.cancel(manifest, signal);
    fields.late_result =
      Boolean(original(manifest)?.cancelled) &&
      observation.state === "succeeded";
    const saved = original(manifest)?.receipt;
    if (saved && !original(manifest)?.cancelled) {
      const prior = retainedReceipt(manifest, saved);
      if (["succeeded", "failed", "cancelled"].includes(prior.state)) {
        runnerAssert(
          prior.state === observation.state &&
            prior.runtime_id === observation.runtime_id &&
            prior.output_hash === (fields.output_hash ?? null) &&
            prior.log_hash === (fields.log_hash ?? null),
          "SLOP_CASH_RUNNER_TERMINAL_CONFLICT",
        );
        return prior;
      }
    }
    return receipt(manifest, observation.state, fields);
  }
  async function qualified(manifest: RunnerJobManifest) {
    const q = options.qualification
      ? structuredClone(options.qualification)
      : null;
    runnerAssert(
      q &&
        q.valid_until_ms > now() &&
        q.public_internet === false &&
        q.outbound_intercepts === false,
      "SLOP_CASH_RUNNER_UNQUALIFIED",
    );
    runnerAssert(
      q.kind === "injected_test"
        ? options.allowInjectedTest === true
        : q.kind === "production" &&
            options.verifyProductionQualification &&
            (await options.verifyProductionQualification(q)),
      "SLOP_CASH_RUNNER_UNQUALIFIED",
    );
    const profile = parseRunnerResourceProfile(q.resource_profile);
    runnerAssert(
      profile.expires_at > now() &&
        profile.account_identity_hash === q.account_identity_hash &&
        profile.toolchain_hash === manifest.execution.toolchain_hash &&
        profile.image_digest === manifest.execution.image_digest &&
        profile.dependency_manifest_hash ===
          manifest.execution.dependency_manifest_hash &&
        (await runnerHash(profile)) ===
          manifest.execution.resource_profile_hash &&
        (await runnerHash(profile.price)) === q.pricing_identity_hash &&
        profile.qualification ===
          (q.kind === "injected_test" ? "synthetic_test" : "production_e02") &&
        manifest.output.max_output_bytes <= profile.max_output_bytes &&
        manifest.output.max_log_bytes <= profile.max_log_bytes,
      "SLOP_CASH_RUNNER_RESOURCE_MISMATCH",
    );
    const { qualification_hash, ...execution } = manifest.execution;
    const { qualification_hash: _, ...body } = q;
    runnerAssert(
      qualification_hash === q.qualification_hash &&
        q.qualification_hash === (await runnerHash(body)) &&
        canonical(execution) === canonical(q.execution) &&
        q.account_identity_hash ===
          manifest.authorization.account_identity_hash &&
        q.pricing_identity_hash ===
          manifest.authorization.pricing_identity_hash &&
        q.output_schema_hash === manifest.output.schema_hash,
      "SLOP_CASH_RUNNER_QUALIFICATION_MISMATCH",
    );
    return q;
  }
  const port: RunnerPort & {
    close(): void;
    readFinalBill(
      manifest: RunnerJobManifest,
      signal: AbortSignal,
    ): Promise<RunnerSettlementEvidence>;
  } = {
    async readFinalBill(raw, signal) {
      const manifest = await parse(raw),
        row = original(manifest);
      runnerAssert(row, "SLOP_CASH_RUNNER_BILL_UNKNOWN");
      if (row.cancelled && !row.dispatch_intent) {
        // No await in this branch: the durable cancellation and zero intent are
        // checked and proof retained under the exclusive journal owner before
        // another submit could run. A tombstone permanently prevents dispatch.
        const retained = db
          .prepare("SELECT proof FROM runner_no_dispatch WHERE job_id=?")
          .get(manifest.job_id) as { proof: string } | undefined;
        const tombstone = {
          job_id: manifest.job_id,
          manifest_hash: manifest.manifest_hash,
          cancelled: true as const,
          dispatch_intent: false as const,
        };
        const tombstoneHash = sha(Buffer.from(canonical(tombstone)));
        const body = {
          version: "spawn.repository-compute.no-dispatch-proof.v1" as const,
          ...tombstone,
          operation_hash: manifest.authorization.operation_hash,
          effect_id: manifest.authorization.effect_id,
          account_identity_hash: manifest.authorization.account_identity_hash,
          resource_profile_hash: manifest.execution.resource_profile_hash,
          pricing_identity_hash: manifest.authorization.pricing_identity_hash,
          provider_request_id: null,
          receipt_id: "runner_no_dispatch_" + manifest.manifest_hash.slice(7),
          tombstone_hash: tombstoneHash,
        };
        const proof: RunnerNoDispatchProof = {
          ...body,
          evidence_hash: sha(Buffer.from(canonical(body))),
        };
        const encoded = canonical(proof);
        runnerAssert(
          !retained || retained.proof === encoded,
          "SLOP_CASH_RUNNER_NO_DISPATCH_CONFLICT",
        );
        if (!retained)
          db.prepare(
            "INSERT INTO runner_no_dispatch(job_id,proof) VALUES(?,?)",
          ).run(manifest.job_id, encoded);
        return JSON.parse(encoded) as RunnerNoDispatchProof;
      }
      runnerAssert(row.dispatch_intent, "SLOP_CASH_RUNNER_BILL_UNKNOWN");
      const saved = db
        .prepare(
          "SELECT profile,final_usage,final_bill FROM runner_billing WHERE job_id=?",
        )
        .get(manifest.job_id) as
        | {
            profile: string;
            final_usage: string | null;
            final_bill: string | null;
          }
        | undefined;
      runnerAssert(saved, "SLOP_CASH_RUNNER_BILL_UNKNOWN");
      if (saved.final_bill) {
        const bill = JSON.parse(saved.final_bill) as RunnerFinalBill;
        const { evidence_hash, ...body } = bill;
        runnerAssert(
          bill.manifest_hash === manifest.manifest_hash &&
            bill.operation_hash === manifest.authorization.operation_hash &&
            evidence_hash === (await runnerHash(body)),
          "SLOP_CASH_RUNNER_BILL_CORRUPT",
        );
        // Replay of an authenticated original-effect bill is historical evidence.
        // A previously retained null ID neither clears nor contradicts an ID
        // learned later; fresh usage still must pass the persistence pin below.
        if (bill.provider_request_id !== null)
          pinRuntime(manifest, bill.provider_request_id);
        return bill;
      }
      const profile = parseRunnerResourceProfile(JSON.parse(saved.profile));
      runnerAssert(
        (await runnerHash(profile)) ===
          manifest.execution.resource_profile_hash,
        "SLOP_CASH_RUNNER_BILL_PROFILE",
      );
      const rawUsage = await options.runtime.readUsage?.(manifest, signal);
      runnerAssert(rawUsage, "SLOP_CASH_RUNNER_BILL_UNKNOWN");
      const usage = parseRunnerFinalUsage(rawUsage),
        { evidence_hash, ...usageBody } = usage;
      runnerAssert(
        usage.job_id === manifest.job_id &&
          usage.manifest_hash === manifest.manifest_hash &&
          evidence_hash === (await runnerHash(usageBody)),
        "SLOP_CASH_RUNNER_USAGE_MISMATCH",
      );
      for (const key of [
        "cpu_millis",
        "wall_millis",
        "memory_mb_millis",
        "output_bytes",
        "log_bytes",
      ] as const)
        runnerAssert(
          usage.usage[key] <=
            Number(profile[("max_" + key) as keyof RunnerResourceProfile]),
          "SLOP_CASH_RUNNER_USAGE_LIMIT",
        );
      const body = {
        version: "spawn.repository-compute.final-bill.v1" as const,
        manifest_hash: manifest.manifest_hash,
        operation_hash: manifest.authorization.operation_hash,
        account_identity_hash: manifest.authorization.account_identity_hash,
        resource_profile_hash: manifest.execution.resource_profile_hash,
        pricing_identity_hash: manifest.authorization.pricing_identity_hash,
        provider_request_id: usage.runtime_id,
        receipt_id: usage.receipt_id,
        usage: usage.usage,
        actual_cost_micro_usd: runnerUsageCost(profile, usage.usage),
        complete_original_provider_bill: true as const,
      };
      const bill = { ...body, evidence_hash: await runnerHash(body) };
      const winner = db
        .prepare("SELECT final_bill FROM runner_billing WHERE job_id=?")
        .get(manifest.job_id) as { final_bill: string | null };
      runnerAssert(
        !winner.final_bill || winner.final_bill === canonical(bill),
        "SLOP_CASH_RUNNER_BILL_CONFLICT",
      );
      pinRuntime(manifest, usage.runtime_id);
      db.prepare(
        "UPDATE runner_billing SET final_usage=?,final_bill=? WHERE job_id=?",
      ).run(canonical(usage), canonical(bill), manifest.job_id);
      // Return the same canonical object representation as durable replay.
      return JSON.parse(canonical(bill)) as RunnerFinalBill;
    },
    async inspectRunnerJob(raw) {
      const manifest = await parse(raw);
      const row = original(manifest);
      if (!row) return null;
      if (row.cancelled && !row.dispatch_intent)
        return zeroIntentCancellation(manifest, row);
      return row.receipt
        ? retainedReceipt(manifest, row.receipt)
        : receipt(manifest, row.dispatch_intent ? "submitted" : "pending");
    },
    async reconcileRunnerJob(raw, signal) {
      const manifest = await parse(raw),
        row = original(manifest);
      if (!row) return null;
      // Completed history does not become late merely because it is reread.
      const completed = terminalOriginal(manifest);
      if (completed) return completed;
      expireOriginal(manifest);
      const retained = original(manifest)!;
      // No runtime original can exist before our durable dispatch intent. The
      // tombstone also fences any in-flight source preparation or later submit.
      if (retained.cancelled && !retained.dispatch_intent)
        return zeroIntentCancellation(manifest, retained);
      // Tombstone and receipt precede cleanup; failures cannot restore dispatch.
      if (retained.cancelled) await options.runtime.cancel(manifest, signal);
      let observation: RuntimeObservation | null;
      try {
        observation = await options.runtime.inspect(manifest, signal);
      } catch (error) {
        // Inspection itself may have crossed the deadline.
        if (expireOriginal(manifest))
          await options.runtime.cancel(manifest, signal);
        throw error;
      }
      return observe(manifest, observation, signal);
    },
    async cancelRunnerJob(raw, signal) {
      const manifest = await parse(raw);
      const prior = original(manifest);
      if (prior?.cancelled && !prior.dispatch_intent)
        return zeroIntentCancellation(manifest, prior);
      if (!prior) insert(manifest, true);
      else
        db.prepare(
          "UPDATE runner_originals SET cancelled=1 WHERE job_id=?",
        ).run(manifest.job_id);
      const value = receipt(manifest, "cancelled", {
        runtime_id: knownRuntime(manifest),
      });
      // Zero intent proves this service never submitted the original. Cleanup
      // availability cannot prevent native proof-based settlement in that case.
      if (original(manifest)!.dispatch_intent)
        await options.runtime.cancel(manifest, signal);
      return value;
    },
    async submitRunnerJob(raw, signal) {
      signal.throwIfAborted();
      const manifest = await parse(raw);
      const row = original(manifest);
      if (row?.cancelled || row?.dispatch_intent)
        return (await port.reconcileRunnerJob(manifest, signal))!;
      const inFlight = pending.get(manifest.job_id);
      if (inFlight) return inFlight;
      const work = (async () => {
        runnerAssert(
          options.freshEnabled() && now() < manifest.lease.dispatch_deadline_ms,
          "SLOP_CASH_RUNNER_FRESH_BLOCKED",
        );
        await qualified(manifest);
        await options.authorize(manifest);
        // Recheck after async authorization: cancellation may already own this key.
        if (!original(manifest)) insert(manifest);
        if (original(manifest)?.cancelled)
          return (await port.inspectRunnerJob(manifest))!;
        const source = await options.readPreparedSource(manifest, signal);
        const qualification = await qualified(manifest);
        await options.authorize(manifest);
        signal.throwIfAborted();
        if (original(manifest)?.cancelled)
          return (await port.inspectRunnerJob(manifest))!;
        runnerAssert(
          options.freshEnabled() && now() < manifest.lease.dispatch_deadline_ms,
          "SLOP_CASH_RUNNER_FRESH_BLOCKED",
        );
        runnerAssert(
          qualification.valid_until_ms > now() &&
            qualification.resource_profile.expires_at > now(),
          "SLOP_CASH_RUNNER_QUALIFICATION_EXPIRED",
        );
        // Persist before the only runtime submit. An uncertain ACK remains an
        // original; even inspect(absent) cannot authorize replacement dispatch.
        db.prepare(
          "INSERT OR IGNORE INTO runner_billing(job_id,profile) VALUES(?,?)",
        ).run(manifest.job_id, canonical(qualification.resource_profile));
        const claim = db
          .prepare(
            "UPDATE runner_originals SET dispatch_intent=1 WHERE job_id=? AND dispatch_intent=0 AND cancelled=0",
          )
          .run(manifest.job_id);
        runnerAssert(claim.changes === 1, "SLOP_CASH_RUNNER_DISPATCH_CONFLICT");
        const observation = await options.runtime.submit(
          manifest,
          source,
          signal,
          qualification,
        );
        return observe(manifest, observation, signal);
      })();
      pending.set(manifest.job_id, work);
      try {
        return await work;
      } finally {
        pending.delete(manifest.job_id);
      }
    },
    close() {
      runnerAssert(pending.size === 0, "SLOP_CASH_RUNNER_BUSY");
      db.close();
    },
  };
  return port;
}
