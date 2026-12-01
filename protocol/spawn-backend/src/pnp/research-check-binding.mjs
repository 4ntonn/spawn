// Retained checker consistency and research projection; neither is a grant or a checker run.
const rawDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const pins = ['base_sha','checker_sha256','verifier_sha256','guard_sha256','toolchain_sha256','lakefile_sha256','lake_manifest_sha256','mathlib_sha','image_sha256','command_profile'];
const terminal = state => state === 'completed' || state === 'cancelled';

export function pnpCheckBindingError(manifest, candidate, check, hash) {
  if (!manifest || !candidate || !check) return 'PNP_CHECK_INPUT_REQUIRED';
  const digest = value => hash(value).slice(7);
  if (manifest.schema !== 'spawn.pnp.proof-manifest.v1' ||
      typeof candidate.source !== 'string' || !rawDigest(candidate.sha256) ||
      digest(candidate.source) !== candidate.sha256 || typeof manifest.statement !== 'string' ||
      !rawDigest(manifest.statement_sha256) || digest(manifest.statement) !== manifest.statement_sha256)
    return 'PNP_CHECK_INPUT_MISMATCH';
  const manifest_sha256 = digest(manifest);
  const intent = digest({schema:'spawn.pnp.worker-intent.v1',manifest_sha256,candidate_sha256:candidate.sha256});
  if (check.schema !== 'spawn.pnp.worker-snapshot.v1' || check.check_id !== intent ||
      check.intent_sha256 !== intent || check.operation_id !== 'pnp-check:'+intent ||
      check.manifest_sha256 !== manifest_sha256 || check.scope !== manifest.scope ||
      check.attempt_id !== manifest.attempt_id || check.candidate_sha256 !== candidate.sha256 ||
      !['queued','running','cancel_requested','completed','cancelled'].includes(check.state) ||
      terminal(check.state) !== (check.receipt !== null)) return 'PNP_CHECK_BINDING_MISMATCH';
  if (check.receipt === null) return null;
  const {receipt_sha256,...receipt} = check.receipt;
  if (receipt.schema !== 'spawn.pnp.worker-receipt.v1' || !rawDigest(receipt_sha256) || digest(receipt) !== receipt_sha256 ||
      receipt.check_id !== check.check_id || receipt.operation_id !== check.operation_id ||
      receipt.intent_sha256 !== intent || receipt.manifest_sha256 !== manifest_sha256 ||
      receipt.scope !== manifest.scope || receipt.attempt_id !== manifest.attempt_id ||
      receipt.candidate_sha256 !== candidate.sha256 || receipt.statement_sha256 !== manifest.statement_sha256 ||
      !['accepted','rejected','refused','fault','cancelled'].includes(receipt.verdict) ||
      (['accepted','rejected'].includes(receipt.verdict) && check.state !== 'completed')) return 'PNP_RECEIPT_BINDING_MISMATCH';
  if (pins.some(key => receipt[key] !== manifest[key])) return 'PNP_RECEIPT_PIN_MISMATCH';
  return null;
}

export function pnpResearchCheckerPolicy(manifest, hash) {
  return hash({version:'spawn.research.pnp-checker-policy.v1',...Object.fromEntries(pins.map(key => [key,manifest[key]]))});
}

// Only the host may supply an independently authorized exact candidate selection and
// the authoritative journal/checker snapshot. The pure projection confers no access.
export function projectPnpResearchVerification(selection, manifest, candidate, check, hash, officialEvidence) {
  try {
    if (pnpCheckBindingError(manifest,candidate,check,hash) !== null || !check.receipt ||
        check.receipt.execution !== 'isolated-official') return null;
    const c = selection.candidate;
    if (hash(c) !== selection.candidate_sha256 || c.source.kind !== 'file' ||
        c.source.sha256 !== hash(candidate.source) || c.source.size_bytes !== new TextEncoder().encode(candidate.source).byteLength ||
        c.statement_sha256 !== 'sha256:'+manifest.statement_sha256 ||
        c.checker_policy_sha256 !== pnpResearchCheckerPolicy(manifest,hash) ||
        selection.desk_scope !== manifest.scope || selection.desk_attempt_id !== manifest.attempt_id ||
        selection.manifest_sha256 !== 'sha256:'+check.manifest_sha256 || selection.check_id !== check.check_id ||
        selection.receipt_sha256 !== 'sha256:'+check.receipt.receipt_sha256 ||
        officialEvidence(check.receipt,{file:manifest.file,module:manifest.module,candidate_sha256:candidate.sha256}) !== true) return null;
    const verdict = check.receipt.verdict === 'accepted' ? 'pass' : check.receipt.verdict === 'rejected' ? 'fail' : 'unknown';
    return {kind:'verification',candidate_sha256:selection.candidate_sha256,checker_policy_sha256:c.checker_policy_sha256,
      receipt_sha256:selection.receipt_sha256,evidence_class:'local_checker',verdict};
  } catch { return null; }
}
