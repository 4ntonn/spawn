import { describe, expect, it } from "vitest";
import constellation from "../../../catalogue/backroom-manifests.v1.json";
import {
  sha256Hex,
  skillDependencyDigests,
  type BackroomManifest,
} from "../../src/core/platform-room-seed-manifest";
import {
  forkDependencies,
  resolveForkManifest,
} from "../../src/core/room-fork-manifest";

const blueprint = constellation.manifests.find(
  (m) => m.source_kind === "blueprint",
)!;
const resolve = () => resolveForkManifest(blueprint.room_id)!;

describe("public fork selection", () => {
  it("resolves 111 rooms by ID and site with the exact bytes behind every dependency", () => {
    expect(constellation.manifests).toHaveLength(111);
    for (const published of constellation.manifests) {
      const m = resolveForkManifest(published.room_id)!;
      expect(m).toEqual(published);
      expect(resolveForkManifest(published.site)).toEqual(m);
      const { definition, definition_sha256, services, ...workflow } =
        forkDependencies(m);
      expect(definition_sha256).toBe(m.definition_sha256);
      expect(definition ? sha256Hex(definition) : null).toBe(definition_sha256);
      for (const skill of m.skills) {
        const service = services.find((s) => s.service_id === skill.service_id);
        expect(service).toBeDefined();
        expect(skill.dependency_digests).toEqual([
          sha256Hex(service),
          sha256Hex(workflow),
          ...(definition ? [sha256Hex(definition)] : []),
        ]);
      }
    }
  });

  it("does not turn live workspace identities or unknown names into catalogue authority", () => {
    for (const m of constellation.manifests)
      if (m.native_target_room_id)
        expect(resolveForkManifest(m.native_target_room_id)).toBeUndefined();
    expect(resolveForkManifest("UNKNOWN-99")).toBeUndefined();
  });

  it("rejects missing, reordered and fully rehashed substitutions before creation", () => {
    function reject(edit: (m: BackroomManifest) => void) {
      const m = resolve();
      edit(m);
      const { manifest_sha256, ...selection } = m;
      expect(() => forkDependencies(m)).toThrow("FORK_DEPENDENCY_INCOMPLETE");
      m.manifest_sha256 = sha256Hex(selection);
      expect(m.manifest_sha256).not.toBe(manifest_sha256);
      expect(() => forkDependencies(m)).toThrow("FORK_DEPENDENCY_INCOMPLETE");
    }
    reject((m) => m.skills.pop());
    reject((m) => m.skills[0].dependency_digests.pop());
    reject((m) => m.skills[0].dependency_digests.reverse());
    reject((m) => m.services.pop());
    reject((m) => m.native_stages.pop());
    reject((m) => {
      m.definition_sha256 = "0".repeat(64);
      m.native_stages[0].action += " changed";
      m.skills[0].dependency_digests = skillDependencyDigests(m, m.services[0]);
    });
  });

  it("isolates the approved release and public definitions from child edits", () => {
    const m = resolve();
    const child = forkDependencies(m);
    const original = structuredClone(child);
    m.skills.length = 0;
    child.native_stages[0].action = "private edit";
    child.definition!.name = "private name";
    expect(resolve()).toEqual(blueprint);
    expect(forkDependencies(resolve())).toEqual(original);
  });
});
