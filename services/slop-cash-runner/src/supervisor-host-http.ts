import type { KeyObject } from "node:crypto";
import { canonicalRepositoryData as canonical, REPOSITORY_SOURCE_PROFILE } from "./contracts.ts";
import { closed, parseRunnerJobManifest, runnerAssert as check, runnerHashString, runnerManifestBody } from "./runner-contracts.ts";
import {
  SUPERVISOR_EXECUTION_PROTOCOL, signSupervisor, supervisorHash, supervisorScope,
  supervisorToken, verifySupervisor, type SupervisorAction, type SupervisorIdentity,
  type SupervisorRequest, type SupervisorResponse,
} from "./supervisor-protocol.ts";
import type { SupervisorHost } from "./supervisor-host.ts";

export interface SupervisorHostClient extends SupervisorIdentity {
  key_id: string;
  public_key: KeyObject;
}
export interface SupervisorHostHTTPOptions {
  host: SupervisorHost;
  origin: string;
  clients: readonly SupervisorHostClient[];
  controlKey: { key_id: string; private_key: KeyObject };
  billingKey: { key_id: string; private_key: KeyObject };
  authenticate(request: Request): Promise<boolean>;
}
const CONTROL_BYTES = 256 * 1024;
const LIMITS = REPOSITORY_SOURCE_PROFILE.acquisition_limits;
export const SUPERVISOR_SUBMIT_REQUEST_BYTES =
  Math.ceil(LIMITS.compressed_bytes / 3) * 4 +
  Math.ceil(LIMITS.metadata_bytes / 3) * 4 + CONTROL_BYTES;
const PREFIX = "SLOP_CASH_SUPERVISOR_HTTP_";
function decode(value: unknown, maximum: number): Buffer {
  check(typeof value === "string" && value.length <= Math.ceil(maximum / 3) * 4 &&
    value.length % 4 === 0 && !/[^A-Za-z0-9+/=]/.test(value), PREFIX + "BODY");
  const bytes = Buffer.from(value, "base64");
  check(bytes.length <= maximum && bytes.toString("base64") === value, PREFIX + "BODY");
  return bytes;
}
async function body(request: Request, maximum: number) {
  const length = request.headers.get("content-length");
  check(length === null || (/^(0|[1-9][0-9]*)$/.test(length) &&
    Number.isSafeInteger(Number(length)) && Number(length) <= maximum), PREFIX + "LIMIT");
  const reader = request.body?.getReader();
  check(reader, PREFIX + "BODY");
  const cancel = () => { void reader.cancel().catch(() => {}); };
  request.signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      request.signal.throwIfAborted();
      const item = await reader.read();
      request.signal.throwIfAborted();
      if (item.done) break;
      total += item.value.length;
      check(total <= maximum, PREFIX + "LIMIT");
      chunks.push(item.value);
    }
    if (length !== null) check(Number(length) === total, PREFIX + "BODY");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total));
    const value = JSON.parse(text);
    check(canonical(value) === text, PREFIX + "CANONICAL");
    return value;
  } finally {
    request.signal.removeEventListener("abort", cancel);
    cancel();
  }
}
export function createSupervisorHostHandler(options: SupervisorHostHTTPOptions) {
  const origin = new URL(options.origin);
  check(origin.protocol === "https:" && origin.origin === options.origin &&
    !origin.username && !origin.password, PREFIX + "ORIGIN");
  const clients = options.clients.map((client) => {
    supervisorToken(client.key_id);
    for (const value of [client.host_identity_hash, client.account_identity_hash,
      client.pricing_identity_hash, client.qualification_hash]) runnerHashString(value);
    check(client.host_identity_hash === options.host.hostIdentityHash &&
      client.public_key.type === "public" && client.public_key.asymmetricKeyType === "ed25519",
    PREFIX + "KEY");
    return { ...client };
  });
  const control = { ...options.controlKey }, billing = { ...options.billingKey };
  for (const key of [control, billing]) {
    supervisorToken(key.key_id);
    check(key.private_key.type === "private" && key.private_key.asymmetricKeyType === "ed25519", PREFIX + "KEY");
  }
  check(control.key_id !== billing.key_id &&
    !control.private_key.equals(billing.private_key), PREFIX + "KEY");
  let inFlight = 0;
  let submitting = false;
  return async (request: Request): Promise<Response> => {
    const headers = { "content-type": "application/json", "cache-control": "no-store" };
    let acquired: SupervisorAction | null = null;
    try {
      request.signal.throwIfAborted();
      if (!(await options.authenticate(request)))
        return new Response('{"error":"SLOP_CASH_SUPERVISOR_UNAUTHORIZED"}', { status: 401, headers });
      const url = new URL(request.url);
      const match = /^\/v2\/isolated-runner\/(submit|inspect|cancel|usage|artifact)$/.exec(url.pathname);
      if (request.method !== "POST" || !match || request.url !== origin.origin + url.pathname)
        return new Response('{"error":"NOT_FOUND"}', { status: 404, headers });
      check(request.headers.get("content-type") === "application/json", PREFIX + "BODY");
      const action = match[1] as SupervisorAction;
      check(inFlight < 8 && (action !== "submit" || !submitting), PREFIX + "BUSY");
      acquired = action;
      inFlight++;
      if (action === "submit") submitting = true;
      const envelope = closed(await body(request, action === "submit" ? SUPERVISOR_SUBMIT_REQUEST_BYTES : CONTROL_BYTES),
        ["payload", "signature"]);
      const payload = closed(envelope.payload, ["version", "key_id", "nonce", "origin", "method", "path", "scope", "body_hash", "body"]);
      const scope = closed(payload.scope, ["host_identity_hash", "account_identity_hash", "pricing_identity_hash", "qualification_hash", "job_key", "effect_key", "manifest_hash"]);
      const client = clients.find((key) => key.key_id === payload.key_id &&
        key.host_identity_hash === scope.host_identity_hash &&
        key.account_identity_hash === scope.account_identity_hash &&
        key.pricing_identity_hash === scope.pricing_identity_hash &&
        key.qualification_hash === scope.qualification_hash);
      check(client, PREFIX + "TRUST");
      verifySupervisor(envelope, client.public_key);
      check(payload.version === SUPERVISOR_EXECUTION_PROTOCOL && payload.origin === origin.origin &&
        payload.path === url.pathname && payload.method === "POST" &&
        typeof payload.nonce === "string" && /^[a-f0-9]{64}$/.test(payload.nonce), PREFIX + "BINDING");
      const contents = closed(payload.body, ["manifest", "input"]);
      check(payload.body_hash === supervisorHash(contents), PREFIX + "BINDING");
      const manifest = parseRunnerJobManifest(contents.manifest);
      check(manifest.manifest_hash === supervisorHash(runnerManifestBody(manifest)) &&
        canonical(scope) === canonical(supervisorScope(manifest, options.host.hostIdentityHash)), PREFIX + "BINDING");
      let result: SupervisorResponse["result"];
      if (action === "submit") {
        const input = closed(contents.input, ["archive_base64", "files_manifest_base64", "qualification"]);
        result = await options.host.submit(manifest, {
          archive: decode(input.archive_base64, LIMITS.compressed_bytes),
          files_manifest: decode(input.files_manifest_base64, LIMITS.metadata_bytes),
        }, input.qualification, request.signal);
      } else if (action === "artifact") {
        result = await options.host.artifact(manifest, contents.input, request.signal);
      } else {
        check(contents.input === null, PREFIX + "BODY");
        result = action === "inspect" ? await options.host.inspect(manifest, request.signal) :
          action === "cancel" ? await options.host.cancel(manifest, request.signal) :
            await options.host.usage(manifest, request.signal);
      }
      const key = action === "usage" ? billing : control;
      const response: SupervisorResponse = {
        version: SUPERVISOR_EXECUTION_PROTOCOL, key_id: key.key_id,
        nonce: payload.nonce, request_hash: supervisorHash(payload),
        scope: (payload as unknown as SupervisorRequest).scope, result,
      };
      return new Response(canonical(signSupervisor(response, key.private_key)), { status: 200, headers });
    } catch {
      return new Response('{"error":"SLOP_CASH_SUPERVISOR_UNCERTAIN"}', { status: 409, headers });
    } finally {
      if (acquired !== null) {
        inFlight--;
        if (acquired === "submit") submitting = false;
      }
    }
  };
}
