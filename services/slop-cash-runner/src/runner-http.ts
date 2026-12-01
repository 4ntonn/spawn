/** Private service transport. Authentication is installed server-side and cannot
 * be inferred from a caller's manifest/funding hashes. No public browser route. */
import {
  closed,
  parseRunnerJobManifest,
  parseRunnerReceipt,
  RunnerError,
  runnerAssert,
  runnerHash,
  runnerReceiptBody,
  type RunnerPort,
  type RunnerJobManifest,
} from "./runner-contracts.ts";
const MAX_BODY = 128 * 1024;
async function boundedJson(request: Request | Response) {
  const reader = request.body?.getReader();
  runnerAssert(reader, "SLOP_CASH_RUNNER_HTTP_BODY");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      size += item.value.length;
      runnerAssert(size <= MAX_BODY, "SLOP_CASH_RUNNER_HTTP_LIMIT");
      chunks.push(item.value);
    }
  } finally {
    await reader.cancel();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}
export interface PrivateRunnerHandlerOptions {
  runner: RunnerPort;
  authenticate(request: Request): Promise<boolean>;
  hostFunding?: {
    capacity(input: unknown): Promise<unknown>;
    readFinalBill(input: unknown, identity: unknown): Promise<unknown>;
  };
}
export function createPrivateRunnerHandler(
  options: PrivateRunnerHandlerOptions,
) {
  return async (request: Request): Promise<Response> => {
    try {
      if (!(await options.authenticate(request)))
        return Response.json(
          { error: "SLOP_CASH_RUNNER_UNAUTHORIZED" },
          { status: 401 },
        );
      const path = new URL(request.url).pathname;
      if (
        request.method === "POST" &&
        options.hostFunding &&
        ["/v1/runner-funding/capacity", "/v1/runner-funding/bill"].includes(
          path,
        )
      ) {
        const value = closed(
          await boundedJson(request),
          path.endsWith("/bill")
            ? ["operation", "binding", "identity"]
            : ["operation", "binding"],
        );
        const input = { operation: value.operation, binding: value.binding };
        const result = path.endsWith("/bill")
          ? await options.hostFunding.readFinalBill(input, value.identity)
          : await options.hostFunding.capacity(input);
        return Response.json(result, {
          headers: { "cache-control": "no-store" },
        });
      }
      if (
        request.method !== "POST" ||
        ![
          "/v1/runner-jobs/submit",
          "/v1/runner-jobs/reconcile",
          "/v1/runner-jobs/cancel",
          "/v1/runner-jobs/inspect",
        ].includes(path)
      )
        return Response.json({ error: "NOT_FOUND" }, { status: 404 });
      const manifest = parseRunnerJobManifest(await boundedJson(request));
      const receipt = path.endsWith("/submit")
        ? await options.runner.submitRunnerJob(manifest, request.signal)
        : path.endsWith("/cancel")
          ? await options.runner.cancelRunnerJob(manifest, request.signal)
          : path.endsWith("/reconcile")
            ? await options.runner.reconcileRunnerJob(manifest, request.signal)
            : await options.runner.inspectRunnerJob(manifest);
      return Response.json(receipt, {
        headers: { "cache-control": "no-store" },
      });
    } catch (error) {
      return Response.json(
        {
          error:
            error instanceof RunnerError
              ? error.code
              : "SLOP_CASH_RUNNER_PRIVATE_FAILURE",
        },
        { status: 409, headers: { "cache-control": "no-store" } },
      );
    }
  };
}
/** A Worker can install a service binding's fetch here; credentials remain in the
 * host binding, never the manifest. No caller-selected URL or public fetch. */
export function createPrivateRunnerClient(transport: {
  fetch(request: Request): Promise<Response>;
}): RunnerPort {
  async function call(
    action: string,
    manifest: RunnerJobManifest,
    signal?: AbortSignal,
  ) {
    const parsed = parseRunnerJobManifest(manifest);
    const response = await transport.fetch(
      new Request("https://private-runner.invalid/v1/runner-jobs/" + action, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(parsed),
        signal,
      }),
    );
    runnerAssert(response.ok, "SLOP_CASH_RUNNER_TRANSPORT_UNCERTAIN");
    const value = await boundedJson(response);
    if (value === null) {
      runnerAssert(
        action === "inspect" || action === "reconcile",
        "SLOP_CASH_RUNNER_RECEIPT_REQUIRED",
      );
      return null;
    }
    const receipt = parseRunnerReceipt(value);
    runnerAssert(
      receipt.job_id === parsed.job_id &&
        receipt.manifest_hash === parsed.manifest_hash &&
        receipt.receipt_hash === (await runnerHash(runnerReceiptBody(receipt))),
      "SLOP_CASH_RUNNER_RECEIPT_MISMATCH",
    );
    return receipt;
  }
  return {
    submitRunnerJob: async (manifest, signal) =>
      (await call("submit", manifest, signal))!,
    cancelRunnerJob: async (manifest, signal) =>
      (await call("cancel", manifest, signal))!,
    reconcileRunnerJob: (manifest, signal) =>
      call("reconcile", manifest, signal),
    inspectRunnerJob: (manifest) => call("inspect", manifest),
  };
}
