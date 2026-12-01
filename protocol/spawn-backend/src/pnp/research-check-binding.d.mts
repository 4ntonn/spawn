import type { PnpProofManifest, PnpWorkerSnapshot, PnpWorkerReceipt } from "./worker-contracts";
import type { Candidate, Digest, Payload } from "../core/research-exchange.mjs";
type CandidateBytes = { source: string; sha256: string };
type Hash = (value: unknown) => string;
export type PnpResearchSelection = {
  candidate: Candidate; candidate_sha256: Digest; desk_scope: string; desk_attempt_id: string;
  manifest_sha256: Digest; check_id: string; receipt_sha256: Digest;
};
export function pnpCheckBindingError(manifest: PnpProofManifest | null, candidate: CandidateBytes | null, check: PnpWorkerSnapshot | null, hash: Hash): string | null;
export function pnpResearchCheckerPolicy(manifest: PnpProofManifest, hash: Hash): Digest;
export function projectPnpResearchVerification(selection: PnpResearchSelection, manifest: PnpProofManifest, candidate: CandidateBytes, check: PnpWorkerSnapshot, hash: Hash, officialEvidence: (receipt: PnpWorkerReceipt, original: Pick<PnpProofManifest, "file" | "module"> & { candidate_sha256: string }) => boolean): Extract<Payload, {kind:"verification"}> | null;
