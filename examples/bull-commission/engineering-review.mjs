import { isCliEntry } from './cli-entry.mjs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { checkCatalog, parseManifestJson, readRegularFileBounded } from '../../connectors/check-catalog.mjs';

const contractUrl = new URL('../../agents/mcp-contract/spawn-mcp-tools.v1.json', import.meta.url);
const checkerUrl = new URL('../../connectors/check-catalog.mjs', import.meta.url);
const referenceBytes = await readFile(contractUrl);
const reference = JSON.parse(referenceBytes);
const digest = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

const listing = {
  service_id: 'engineering.connector-catalog-review',
  revision: 1,
  name: 'Engineering review of a connected host catalog',
  availability: 'example_requires_provider_enrollment',
  chain: 'base',
  asset: 'usdc',
  proposed_micro_usdc: '25000000',
  input: 'One authorized SPAWN catalog observation, at most 8 MiB, retained in the approved review environment.',
  deliverable: 'One reproducible JSON comparison of the supplied capture against the pinned SPAWN MCP contract.',
  acceptance_criteria: [
    'The saved proposal binds the capture, reference contract and comparison program by SHA-256.',
    'The report identifies the original bilateral conversation draft and transcript.',
    'The reviewer reproduces the exact report bytes, including any missing tools or schema discrepancies.',
  ],
  reference_hash: digest(referenceBytes),
  checker_hash: digest(await readFile(checkerUrl)),
};

function parseJson(bytes) {
  try {
    // ignoreBOM: true matches the pinned checker CLI: a BOM is preserved and
    // rejected as invalid_json instead of being silently stripped, so every
    // accepted capture/draft can be reproduced with the pinned program.
    return parseManifestJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    throw new Error('invalid_json');
  }
}

export function proposalFor(captureBytes) {
  return {
    title: listing.name,
    summary: [
      'Service ' + listing.service_id + ' revision ' + listing.revision + '.',
      'One Base USDC arbiter escrow commission. Capture ' + digest(captureBytes) + '.',
      'SPAWN MCP contract ' + listing.reference_hash + '. Checker ' + listing.checker_hash + '.',
    ].join(' '),
    deliverable: listing.deliverable,
    acceptance_criteria: [...listing.acceptance_criteria],
    proposed_micro_usdc: listing.proposed_micro_usdc,
  };
}

export function reportBytes(captureBytes, draft) {
  const idPattern = /^[A-Za-z0-9_-]{1,128}$/;
  if (draft?.schema_version !== 'spawn.conversation-proposal-draft.v1' ||
      draft.agreement !== 'both_installations' ||
      draft.status !== 'draft' || draft.funding !== 'owner_approval_required' ||
      draft.submitted !== false || draft.spends !== false ||
      draft.publishes !== false || draft.job_id !== null ||
      ![draft.draft_id, draft.conversation_id].every(id => typeof id === 'string' && idPattern.test(id)) ||
      typeof draft.transcript_hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(draft.transcript_hash)) {
    throw new Error('bilateral_draft_required');
  }
  if (!isDeepStrictEqual(draft.proposal, proposalFor(captureBytes))) {
    throw new Error('proposal_mismatch');
  }
  const comparison = checkCatalog(parseJson(captureBytes), reference);
  const report = {
    schema_version: 'spawn.engineering-catalog-review.v1',
    service_id: listing.service_id,
    service_revision: listing.revision,
    conversation_id: draft.conversation_id,
    draft_id: draft.draft_id,
    transcript_hash: draft.transcript_hash,
    capture_hash: digest(captureBytes),
    reference_hash: listing.reference_hash,
    checker_hash: listing.checker_hash,
    comparison,
  };
  return Buffer.from(JSON.stringify(report, null, 2) + '\n');
}

export function verifyDelivery(captureBytes, draft, received) {
  if (!reportBytes(captureBytes, draft).equals(received)) throw new Error('delivery_mismatch');
  return { status: 'report_reproduced', draft_id: draft.draft_id, artifact_hash: digest(received) };
}

function sampleCapture() {
  const identity = {
    owner_id: 'sample-owner', project_id: 'sample-project', bot_id: 'sample-bot',
    installation_id: 'sample-installation', grant_id: 'sample-grant', grant_epoch: 1,
    room_access: 'selected', room_policy_revision: 1, room_creation_allowed: false,
    home_room_id: null, scopes: [], room_ids: [], job_ids: [],
  };
  return {
    schema_version: 'spawn.host-catalog-observation.v1', before: identity, after: identity,
    pages: [{ cursor: null, tools: [], nextCursor: null }],
  };
}

async function cli([operation, ...paths]) {
  if (operation === 'listing' && paths.length === 0) return listing;
  if (operation === 'sample-capture' && paths.length === 0) return sampleCapture();
  const arity = new Map([['proposal', 1], ['deliver', 2], ['verify', 3]]);
  if (paths.length !== arity.get(operation)) throw new Error('expected_listing_sample-capture_proposal_deliver_or_verify');
  const capture = await readRegularFileBounded(paths[0], 8 * 1024 * 1024);
  if (operation === 'proposal') {
    checkCatalog(parseJson(capture), reference);
    return proposalFor(capture);
  }
  const draft = parseJson(await readRegularFileBounded(paths[1], 64 * 1024));
  if (operation === 'deliver') return reportBytes(capture, draft);
  const received = await readRegularFileBounded(paths[2], 256 * 1024);
  return verifyDelivery(capture, draft, received);
}

if (isCliEntry(import.meta)) {
  try {
    const result = await cli(process.argv.slice(2));
    process.stdout.write(Buffer.isBuffer(result) ? result : JSON.stringify(result, null, 2) + '\n');
  } catch (error) {
    const reason = /^[a-z_-]+$/.test(error?.message) ? error.message : 'file_or_input_unavailable';
    console.error(reason);
    process.exitCode = 1;
  }
}
