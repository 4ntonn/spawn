import * as v from 'valibot';
import rawCatalogue from '../../../protocol/catalogue/backroom-manifests.v1.json' with { type: 'json' };
import {
  backroomCatalogueSchema,
  type BackroomCatalogue,
  type BackroomManifest,
} from './duty-contracts.ts';

let cachedCatalogue: BackroomCatalogue | undefined;
let cachedIndex: ReadonlyMap<string, BackroomManifest> | undefined;

export function loadBackroomCatalogue(): BackroomCatalogue {
  if (!cachedCatalogue) {
    const parsed = v.parse(backroomCatalogueSchema, rawCatalogue);
    const byId = new Map<string, BackroomManifest>();
    for (const manifest of parsed.manifests) {
      if (byId.has(manifest.room_id)) {
        throw new Error(`DUPLICATE_BACKROOM_MANIFEST:${manifest.room_id}`);
      }
      byId.set(manifest.room_id, manifest);
    }
    cachedCatalogue = parsed;
    cachedIndex = byId;
  }
  return cachedCatalogue;
}

export function listBackroomManifests(): readonly BackroomManifest[] {
  return loadBackroomCatalogue().manifests;
}

export function getBackroomManifest(roomId: string): BackroomManifest {
  loadBackroomCatalogue();
  const manifest = cachedIndex?.get(roomId);
  if (!manifest) {
    throw new Error(`BACKROOM_MANIFEST_NOT_FOUND:${roomId}`);
  }
  return manifest;
}
