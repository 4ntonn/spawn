import type { RunnerJobManifest } from "./runner-contracts.ts";
import type { RunnerQualification } from "./runner-service.ts";
import type { VerifiedPreparedSource } from "./source-materializer.ts";
import type { SupervisorExecutionTermination } from "./supervisor-protocol.ts";

export interface SupervisorExecutionOriginal {
  manifest: RunnerJobManifest;
  runtime_id: string;
}

export interface SupervisorExecutorObservation {
  runtime_id: string;
  state: "submitted" | "running" | "succeeded" | "failed" | "cancelled";
  output: Uint8Array | null;
  logs: Uint8Array | null;
  termination: SupervisorExecutionTermination | null;
}

export type SupervisorDispatch = (
  launch: () => SupervisorExecutorObservation | null,
) => Promise<SupervisorExecutorObservation | null>;

export interface SupervisorExecutor<Prepared = unknown> {
  prepare(
    original: SupervisorExecutionOriginal,
    source: VerifiedPreparedSource,
    qualification: RunnerQualification,
    signal: AbortSignal,
  ): Promise<Prepared>;
  discard?(prepared: Prepared): Promise<void>;
  start(
    original: SupervisorExecutionOriginal,
    prepared: Prepared,
    signal: AbortSignal,
    dispatch: SupervisorDispatch,
  ): Promise<SupervisorExecutorObservation | null>;
  inspect(
    original: SupervisorExecutionOriginal,
    signal: AbortSignal,
  ): Promise<SupervisorExecutorObservation | null>;
  cancel(
    original: SupervisorExecutionOriginal,
    signal: AbortSignal,
  ): Promise<SupervisorExecutorObservation | null>;
}
