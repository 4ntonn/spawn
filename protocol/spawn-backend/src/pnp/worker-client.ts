import { z } from "zod";
import { workerOutboundInit } from "../worker-fetch";
import { pnpWorkerVerdictHasEvidence, type PnpWorkerCapabilities, type PnpWorkerDispatch, type PnpWorkerPort, type PnpWorkerReceipt, type PnpWorkerSnapshot } from "./worker-contracts";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const gitHash = z.string().regex(/^[0-9a-f]{40}$/);
const instant = z.string().datetime({ offset: true });
const pins = {
  base_sha: gitHash,
  checker_sha256: hash,
  verifier_sha256: hash,
  guard_sha256: hash,
  toolchain_sha256: hash,
  lakefile_sha256: hash,
  lake_manifest_sha256: hash,
  mathlib_sha: gitHash,
  image_sha256: hash,
  command_profile: z.literal("pequalnp-official-check-v1"),
};
const log = z.object({ sha256: hash, bytes: z.number().int().nonnegative(), limit_bytes: z.number().int().positive(), truncated: z.boolean() });
const dependency = z.object({ module: z.string().regex(/^PEqualNP(?:\.[A-Za-z][A-Za-z0-9_]*)+$/), sha256: hash });
const limits = {
  cpu_count: z.number().int().positive(), memory_bytes: z.number().int().positive(),
  memory_swap_bytes: z.number().int().nonnegative(), pids: z.number().int().positive(),
  queue_seconds: z.number().int().positive(), output_bytes: z.number().int().positive(),
};
const receiptSchema = z.object({
  ...pins,
  schema: z.literal("spawn.pnp.worker-receipt.v1"),
  check_id: hash, operation_id: z.string().min(1).max(256), intent_sha256: hash,
  manifest_sha256: hash, scope: hash, attempt_id: z.string().min(1).max(256),
  candidate_sha256: hash, statement_sha256: hash,
  verdict: z.enum(["accepted", "rejected", "refused", "fault", "cancelled"]),
  reason: z.string().max(4096), exit_code: z.number().int().nullable(), signal: z.number().int().positive().nullable(),
  timed_out: z.boolean(), output_limit_exceeded: z.boolean(), inputs_unchanged: z.boolean(),
  official_manifest: z.object({ rests_on: z.array(dependency), defs: z.array(dependency) }).nullable(),
  execution: z.enum(["isolated-official", "fixture"]), command: z.array(z.string()),
  limits: z.object({ ...limits, wall_seconds: z.number().int().positive() }),
  stdout: log, stderr: log,
  created_at: instant, started_at: instant.nullable(), finished_at: instant, deadline_at: instant.nullable(),
  receipt_sha256: hash,
});
const snapshotSchema = z.object({
  schema: z.literal("spawn.pnp.worker-snapshot.v1"),
  check_id: hash, operation_id: z.string().min(1).max(256), intent_sha256: hash, manifest_sha256: hash,
  scope: hash, attempt_id: z.string().min(1).max(256), candidate_sha256: hash,
  state: z.enum(["queued", "running", "cancel_requested", "completed", "cancelled"]),
  created_at: instant, started_at: instant.nullable(), finished_at: instant.nullable(), deadline_at: instant.nullable(),
  receipt: receiptSchema.nullable(),
});
const capabilitiesSchema = z.object({
  schema: z.literal("spawn.pnp.worker-capabilities.v1"), ready: z.boolean(), provisioned: z.boolean(), qualified: z.boolean(),
  execution: z.enum(["isolated-official", "fixture"]), reason: z.string(), checked_at: instant,
  pins: z.object(pins).nullable(), source_verification: z.array(z.object({ path: z.string(), sha256: hash })),
  image_verification: z.object({ id: z.string().regex(/^sha256:[0-9a-f]{64}$/), rootless: z.boolean(), profile_sha256: hash }).nullable(),
  qualification: z.object({ check_id: hash, receipt_sha256: hash, finished_at: instant }).nullable(),
  limits: z.object({ ...limits, max_wall_seconds: z.number().int().positive(), candidate_bytes: z.number().int().positive() }),
});

export class PnpWorkerError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number | null = null, public readonly unknownOutcome = false) {
    super(message);
    this.name = "PnpWorkerError";
  }
}

export function canonicalPnpJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalPnpJson).join(",")}]`;
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonicalPnpJson(object[key])}`).join(",")}}`;
  }
  throw new PnpWorkerError("invalid_canonical_value", "Worker hashes require plain JSON with safe integer numbers.");
}

export async function pnpSha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function verifyPnpWorkerReceipt(receipt: PnpWorkerReceipt): Promise<void> {
  const { receipt_sha256, ...body } = receipt;
  if (await pnpSha256(canonicalPnpJson(body)) !== receipt_sha256) throw new PnpWorkerError("receipt_hash_mismatch", "The worker receipt does not match its content hash.");
  if (!pnpWorkerVerdictHasEvidence(receipt)) {
    throw new PnpWorkerError(
      receipt.verdict === "accepted" ? "invalid_acceptance" : "invalid_rejection",
      "The worker verdict lacks complete official evidence for its exact candidate.",
    );
  }
}

export interface PnpWorkerClientConfig {
  baseUrl: string;
  bearerToken: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
  allowLoopbackHttp?: boolean;
}

export function createPnpWorkerClient(config: PnpWorkerClientConfig): PnpWorkerPort {
  const base = new URL(config.baseUrl);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname);
  if ((base.protocol !== "https:" && !(config.allowLoopbackHttp && base.protocol === "http:" && loopback)) || base.username || base.password || base.search || base.hash || base.pathname !== "/") {
    throw new PnpWorkerError("invalid_configuration", "Configure a fixed HTTPS worker origin; local tests may explicitly allow loopback HTTP.");
  }
  if (config.bearerToken.length < 32 || /[\s\x00-\x1f\x7f]/.test(config.bearerToken)) throw new PnpWorkerError("invalid_configuration", "Configure a service token with at least 32 non-whitespace characters.");
  const transport = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 15_000;
  const maxBytes = config.maxResponseBytes ?? 2_097_152;

  async function request(path: string, method = "GET", body?: unknown, nullable = false): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const response = await transport(new URL(path, base), workerOutboundInit({
        method, headers: { Authorization: `Bearer ${config.bearerToken}`, "Content-Type": "application/json", Accept: "application/json" },
        signal: abort.signal, body: body === undefined ? undefined : canonicalPnpJson(body),
      }));
      if (response.status >= 300 && response.status < 400) throw new PnpWorkerError("redirect_refused", "The configured worker returned a redirect.", response.status, method === "POST");
      if (nullable && response.status === 404) return null;
      const reader = response.body?.getReader();
      if (!reader) throw new PnpWorkerError("invalid_response", "The worker returned an empty body.", response.status, method === "POST");
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        total += part.value.byteLength;
        if (total > maxBytes) { await reader.cancel(); throw new PnpWorkerError("response_too_large", "The worker response exceeded its bound.", response.status, method === "POST"); }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      if (!response.ok) {
        const error = z.object({ error: z.object({ code: z.string(), message: z.string() }) }).safeParse(parsed);
        throw new PnpWorkerError(error.success ? error.data.error.code : "http_error", error.success ? error.data.error.message : "Worker request failed.", response.status, method === "POST" && response.status >= 500);
      }
      return parsed;
    } catch (error) {
      if (error instanceof PnpWorkerError) throw error;
      throw new PnpWorkerError("transport_unknown", "Worker transport failed; recover the original operation before retrying.", null, method === "POST");
    } finally { clearTimeout(timer); }
  }

  async function snapshot(value: unknown): Promise<PnpWorkerSnapshot> {
    const parsed = snapshotSchema.safeParse(value);
    if (!parsed.success) throw new PnpWorkerError("invalid_response", "Worker snapshot failed validation.");
    const item = parsed.data;
    const terminal = item.state === "completed" || item.state === "cancelled";
    if (terminal !== (item.receipt !== null)) throw new PnpWorkerError("invalid_response", "Worker snapshot has inconsistent terminal state.");
    if (item.receipt) {
      for (const key of ["check_id", "operation_id", "intent_sha256", "manifest_sha256", "scope", "attempt_id", "candidate_sha256"] as const) {
        if (item[key] !== item.receipt[key]) throw new PnpWorkerError("receipt_binding_mismatch", "Worker snapshot and receipt bindings differ.");
      }
      await verifyPnpWorkerReceipt(item.receipt);
    }
    return item;
  }

  async function inputIntent(input: PnpWorkerDispatch): Promise<string> {
    if (await pnpSha256(input.candidate_source) !== input.candidate_sha256 || await pnpSha256(canonicalPnpJson(input.manifest)) !== input.manifest_sha256 || await pnpSha256(input.manifest.statement) !== input.manifest.statement_sha256) throw new PnpWorkerError("input_hash_mismatch", "Worker input hashes do not match the supplied bytes.");
    return pnpSha256(canonicalPnpJson({ schema: "spawn.pnp.worker-intent.v1", manifest_sha256: input.manifest_sha256, candidate_sha256: input.candidate_sha256 }));
  }

  async function mutationSnapshot(value: unknown): Promise<PnpWorkerSnapshot> {
    try { return await snapshot(value); }
    catch (error) {
      if (error instanceof PnpWorkerError) throw new PnpWorkerError(error.code, error.message, error.status, true);
      throw error;
    }
  }

  function sameOriginal(result: PnpWorkerSnapshot, original: PnpWorkerDispatch, intent: string): boolean {
    if (result.receipt && !pnpWorkerVerdictHasEvidence(result.receipt, {
      file: original.manifest.file, module: original.manifest.module, candidate_sha256: original.candidate_sha256,
    })) return false;
    return result.check_id === intent && result.intent_sha256 === intent && result.operation_id === original.operation_id && result.manifest_sha256 === original.manifest_sha256 && result.candidate_sha256 === original.candidate_sha256 && result.scope === original.manifest.scope && result.attempt_id === original.manifest.attempt_id;
  }

  return {
    async describe(): Promise<PnpWorkerCapabilities> {
      const parsed = capabilitiesSchema.safeParse(await request("/v1/capabilities"));
      if (!parsed.success) throw new PnpWorkerError("invalid_response", "Worker capabilities failed validation.");
      const item = parsed.data;
      if (item.ready && (!item.provisioned || !item.qualified || !item.pins || !item.image_verification?.rootless || !item.qualification || item.execution !== "isolated-official")) throw new PnpWorkerError("invalid_readiness", "Worker readiness lacks provisioned qualification evidence.");
      return item;
    },
    async dispatch(input: PnpWorkerDispatch): Promise<PnpWorkerSnapshot> {
      const intent = await inputIntent(input);
      const result = await mutationSnapshot(await request("/v1/checks", "POST", input));
      if (!sameOriginal(result, input, intent)) throw new PnpWorkerError("response_binding_mismatch", "Worker dispatch returned another operation's snapshot.", null, true);
      return result;
    },
    async read(checkId) { hash.parse(checkId); const result = await snapshot(await request(`/v1/checks/${checkId}`)); if (result.check_id !== checkId) throw new PnpWorkerError("response_binding_mismatch", "Worker returned another check."); return result; },
    async recover(operationId) { const value = await request(`/v1/operations/${encodeURIComponent(operationId)}`, "GET", undefined, true); if (value === null) return null; const result = await snapshot(value); if (result.operation_id !== operationId) throw new PnpWorkerError("response_binding_mismatch", "Worker recovered another operation."); return result; },
    async cancel(checkId, original) {
      hash.parse(checkId);
      const intent = original ? await inputIntent(original) : null;
      if (intent !== null && intent !== checkId) throw new PnpWorkerError("check_id_mismatch", "Cancellation must address the supplied original intent.");
      const result = await mutationSnapshot(await request(`/v1/checks/${checkId}/cancel`, "POST", original ? { original } : {}));
      if (result.check_id !== checkId || original && intent && !sameOriginal(result, original, intent)) throw new PnpWorkerError("response_binding_mismatch", "Worker cancelled another original operation.", null, true);
      if (result.state === "queued" || result.state === "running") throw new PnpWorkerError("cancellation_not_recorded", "The worker has not acknowledged durable cancellation of the original operation.", null, true);
      return result;
    },
  };
}
