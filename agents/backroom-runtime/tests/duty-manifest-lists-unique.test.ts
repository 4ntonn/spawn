import assert from 'node:assert/strict';
import test from 'node:test';
import * as v from 'valibot';
import { getBackroomManifest } from '../src/duty-catalogue.ts';
import { backroomManifestSchema } from '../src/duty-contracts.ts';

test('a duty manifest cannot list the same output, duty or capability twice', () => {
  const manifest = getBackroomManifest('AL1C3-00');
  assert.equal(v.safeParse(backroomManifestSchema, manifest).success, true);
  const dupOutputs = structuredClone(manifest);
  const outputs = dupOutputs.services[0].permitted_outputs_and_rights.outputs;
  outputs.push(outputs[0]);
  assert.equal(v.safeParse(backroomManifestSchema, dupOutputs).success, false);
  const dupDuties = structuredClone(manifest);
  dupDuties.custodian.duties.push(dupDuties.custodian.duties[0]);
  assert.equal(v.safeParse(backroomManifestSchema, dupDuties).success, false);
  const dupCapabilities = structuredClone(manifest);
  dupCapabilities.declared_capabilities.push(
    dupCapabilities.declared_capabilities[0],
  );
  assert.equal(
    v.safeParse(backroomManifestSchema, dupCapabilities).success,
    false,
  );
});
