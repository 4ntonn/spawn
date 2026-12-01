// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { canonicalPnpJson, createPnpWorkerClient, pnpSha256, verifyPnpWorkerReceipt } from "../src/pnp/worker-client";
import type { PnpProofManifest, PnpWorkerCapabilities, PnpWorkerDispatch, PnpWorkerReceipt, PnpWorkerSnapshot } from "../src/pnp/worker-contracts";

const origin = "https://proof-worker.example.test";
const token = "fixture-service-token-" + "x".repeat(32);
const created = "2026-11-23T13:00:00.000Z";

async function input(): Promise<PnpWorkerDispatch> {
  const manifest: PnpProofManifest = {
    schema: "spawn.pnp.proof-manifest.v1", scope: "a".repeat(64), attempt_id: "assignment-1", gap_id: "L-test-001",
    file: "lean/PEqualNP/Outside/L_test_001.lean", module: "PEqualNP.Outside.L_test_001", statement: "True", statement_sha256: await pnpSha256("True"), imports: ["PEqualNP.Defs"],
    base_sha: "b".repeat(40), mathlib_sha: "c".repeat(40), checker_sha256: "d".repeat(64), verifier_sha256: "d".repeat(64), guard_sha256: "d".repeat(64), toolchain_sha256: "d".repeat(64), lakefile_sha256: "d".repeat(64), lake_manifest_sha256: "d".repeat(64), image_sha256: "d".repeat(64), command_profile: "pequalnp-official-check-v1",
  };
  const candidate = "theorem L_test_001 : True := by trivial\n";
  return { schema: "spawn.pnp.worker-check.v1", operation_id: "pnp-check:fixture", manifest, manifest_sha256: await pnpSha256(canonicalPnpJson(manifest)), candidate_source: candidate, candidate_sha256: await pnpSha256(candidate) };
}

async function queued(request: PnpWorkerDispatch): Promise<PnpWorkerSnapshot> {
  const intent = await pnpSha256(canonicalPnpJson({ schema: "spawn.pnp.worker-intent.v1", manifest_sha256: request.manifest_sha256, candidate_sha256: request.candidate_sha256 }));
  return { schema: "spawn.pnp.worker-snapshot.v1", check_id: intent, operation_id: request.operation_id, intent_sha256: intent, manifest_sha256: request.manifest_sha256, scope: request.manifest.scope, attempt_id: request.manifest.attempt_id, candidate_sha256: request.candidate_sha256, state: "queued", created_at: created, started_at: null, finished_at: null, deadline_at: "2026-11-23T13:05:00.000Z", receipt: null };
}

async function fixtureReceipt(request: PnpWorkerDispatch, job: PnpWorkerSnapshot): Promise<PnpWorkerReceipt> {
  const { schema: _schema, scope, attempt_id, gap_id: _gap, file: _file, module: _module, statement: _statement, statement_sha256, imports: _imports, ...pins } = request.manifest;
  const body = {
    schema: "spawn.pnp.worker-receipt.v1" as const, ...pins, scope, attempt_id, statement_sha256,
    check_id: job.check_id, operation_id: job.operation_id, intent_sha256: job.intent_sha256, manifest_sha256: job.manifest_sha256, candidate_sha256: job.candidate_sha256,
    verdict: "fault" as const, reason: "Explicit fixture; no official proof check ran.", exit_code: null, signal: null, timed_out: false, output_limit_exceeded: false, inputs_unchanged: false, official_manifest: null, execution: "fixture" as const, command: [],
    limits: { cpu_count: 2, memory_bytes: 6979321856, memory_swap_bytes: 19864223744, pids: 256, wall_seconds: 2700, queue_seconds: 300, output_bytes: 16777216 },
    stdout: { sha256: await pnpSha256(""), bytes: 0, limit_bytes: 16777216, truncated: false }, stderr: { sha256: await pnpSha256(""), bytes: 0, limit_bytes: 16777216, truncated: false },
    created_at: created, started_at: created, finished_at: "2026-11-23T13:00:01.000Z", deadline_at: "2026-11-23T13:45:00.000Z",
  };
  return { ...body, receipt_sha256: await pnpSha256(canonicalPnpJson(body)) };
}

function capabilities(): PnpWorkerCapabilities {
  return { schema: "spawn.pnp.worker-capabilities.v1", ready: false, provisioned: false, qualified: false, execution: "fixture", reason: "Explicit fixture transport.", checked_at: created, pins: null, source_verification: [], image_verification: null, qualification: null, limits: { cpu_count: 2, memory_bytes: 6979321856, memory_swap_bytes: 19864223744, pids: 256, max_wall_seconds: 2700, queue_seconds: 300, output_bytes: 16777216, candidate_bytes: 524288 } };
}

describe("PNP configured worker client", () => {
  it("pins the origin, authenticates service requests and keeps fixtures unqualified", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json(capabilities()));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    expect((await client.describe()).ready).toBe(false);
    expect(String(transport.mock.calls[0][0])).toBe(`${origin}/v1/capabilities`);
    expect(transport.mock.calls[0][1]).toMatchObject({ headers: { Authorization: `Bearer ${token}` }, redirect: "manual" });
    expect(() => createPnpWorkerClient({ baseUrl: "http://public.example.test", bearerToken: token })).toThrow();
    expect(() => createPnpWorkerClient({ baseUrl: "https://user:pass@example.test", bearerToken: token })).toThrow();
  });

  it("recovers a lost dispatch acknowledgement under the original operation without automatic replay", async () => {
    const request = await input();
    const original = await queued(request);
    const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("connection lost")).mockResolvedValueOnce(Response.json(original));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    await expect(client.dispatch(request)).rejects.toMatchObject({ code: "transport_unknown", unknownOutcome: true });
    expect(await client.recover(request.operation_id)).toEqual(original);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(String(transport.mock.calls[1][0])).toBe(`${origin}/v1/operations/pnp-check%3Afixture`);
  });

  it("carries the original intent when cancelling before dispatch admission", async () => {
    const request = await input();
    const job = await queued(request);
    const { receipt_sha256: _hash, ...body } = { ...await fixtureReceipt(request, job), verdict: "cancelled" as const, reason: "Original cancelled before admission.", started_at: null, deadline_at: null };
    const receipt = { ...body, receipt_sha256: await pnpSha256(canonicalPnpJson(body)) };
    const cancelled: PnpWorkerSnapshot = { ...job, state: "cancelled", started_at: null, deadline_at: null, finished_at: receipt.finished_at, receipt };
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(cancelled));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    expect(await client.cancel(job.check_id, request)).toEqual(cancelled);
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({ original: request });
    expect(String(transport.mock.calls[0][0])).toBe(`${origin}/v1/checks/${job.check_id}/cancel`);
    expect(await client.dispatch(request)).toEqual(cancelled);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it("validates original cancellation identity and preserves unknown cancellation outcomes", async () => {
    const request = await input();
    const job = await queued(request);
    const transport = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error("cancel acknowledgement lost")).mockResolvedValueOnce(Response.json(job));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    await expect(client.cancel("f".repeat(64), request)).rejects.toMatchObject({ code: "check_id_mismatch", unknownOutcome: false });
    await expect(client.cancel(job.check_id, { ...request, candidate_source: "changed" })).rejects.toMatchObject({ code: "input_hash_mismatch" });
    expect(transport).not.toHaveBeenCalled();
    await expect(client.cancel(job.check_id, request)).rejects.toMatchObject({ code: "transport_unknown", unknownOutcome: true });
    await expect(client.cancel(job.check_id, request)).rejects.toMatchObject({ code: "cancellation_not_recorded", unknownOutcome: true });
  });

  it("preserves cancellation by check id for existing originals", async () => {
    const job = await queued(await input());
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...job, state: "cancel_requested" }));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    expect((await client.cancel(job.check_id)).state).toBe("cancel_requested");
    expect(JSON.parse(String(transport.mock.calls[0][1]?.body))).toEqual({});
  });

  it("refuses redirects without following them or losing the mutation uncertainty", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 307, headers: { Location: "https://another.example.test" } }));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    await expect(client.dispatch(await input())).rejects.toMatchObject({ code: "redirect_refused", unknownOutcome: true });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("bounds responses and distinguishes a missing original", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("x".repeat(100))).mockResolvedValueOnce(Response.json({ error: { code: "not_found", message: "Missing original." } }, { status: 404 }));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport, maxResponseBytes: 50 });
    await expect(client.describe()).rejects.toMatchObject({ code: "response_too_large" });
    expect(await client.recover("missing")).toBeNull();
  });

  it("validates original input hashes before any request and returned bindings afterwards", async () => {
    const request = await input();
    const snapshot = await queued(request);
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...snapshot, candidate_sha256: "f".repeat(64) }));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    await expect(client.dispatch({ ...request, candidate_source: "different" })).rejects.toMatchObject({ code: "input_hash_mismatch" });
    expect(transport).not.toHaveBeenCalled();
    await expect(client.dispatch(request)).rejects.toMatchObject({ code: "response_binding_mismatch", unknownOutcome: true });
  });

  it("checks receipt hashes and never promotes a fixture receipt to accepted", async () => {
    const request = await input();
    const job = await queued(request);
    const receipt = await fixtureReceipt(request, job);
    await expect(verifyPnpWorkerReceipt(receipt)).resolves.toBeUndefined();
    await expect(verifyPnpWorkerReceipt({ ...receipt, reason: "changed" })).rejects.toMatchObject({ code: "receipt_hash_mismatch" });
    const { receipt_sha256: _hash, ...forged } = { ...receipt, verdict: "accepted" as const, exit_code: 0, inputs_unchanged: true, official_manifest: { rests_on: [], defs: [] } };
    await expect(verifyPnpWorkerReceipt({ ...forged, receipt_sha256: await pnpSha256(canonicalPnpJson(forged)) })).rejects.toMatchObject({ code: "invalid_acceptance" });
  });

  it("rechecks exact candidate manifest membership in returned receipts", async () => {
    const request = await input();
    const job = await queued(request);
    const fixture = await fixtureReceipt(request, job);
    const { receipt_sha256: _hash, ...rest } = fixture;
    const verified = {
      ...rest,
      verdict: "accepted" as const, exit_code: 0, inputs_unchanged: true, execution: "isolated-official" as const,
      command: ["timeout", "-k", "30", "1200", "node", "/work/base/tools/check-lean.mjs", "/work/base/" + request.manifest.file, "/work/control/statement.txt", "check"],
      official_manifest: { rests_on: [{ module: request.manifest.module, sha256: request.candidate_sha256 }], defs: [] },
    };
    const seal = async (body: typeof rest | Omit<PnpWorkerReceipt, "receipt_sha256">) =>
      ({ ...body, receipt_sha256: await pnpSha256(canonicalPnpJson(body)) });
    await expect(verifyPnpWorkerReceipt(await seal(verified))).resolves.toBeUndefined();
    for (const target of [
      [],
      [{ module: request.manifest.module, sha256: "9".repeat(64) }],
      [{ module: "PEqualNP.Outside.L_other", sha256: request.candidate_sha256 }],
    ]) {
      const legacy = { ...verified, official_manifest: { rests_on: target, defs: [] } };
      await expect(verifyPnpWorkerReceipt(await seal(legacy))).rejects.toMatchObject({ code: "invalid_acceptance" });
    }
    const rejected = { ...verified, verdict: "rejected" as const, exit_code: 1, official_manifest: null };
    await expect(verifyPnpWorkerReceipt(await seal(rejected))).resolves.toBeUndefined();
    await expect(verifyPnpWorkerReceipt(await seal({ ...rejected, exit_code: 3 }))).rejects.toMatchObject({ code: "invalid_rejection" });
    await expect(verifyPnpWorkerReceipt(await seal({ ...rejected, inputs_unchanged: false }))).rejects.toMatchObject({ code: "invalid_rejection" });
  });

  it("rejects configured labels that claim readiness without actual image and qualification evidence", async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ...capabilities(), ready: true }));
    const client = createPnpWorkerClient({ baseUrl: origin, bearerToken: token, fetch: transport });
    await expect(client.describe()).rejects.toMatchObject({ code: "invalid_readiness" });
  });
});
