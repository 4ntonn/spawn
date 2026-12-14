import { describe, expect, it } from "vitest";
import source from "../../catalogue/backroom-manifests.v1.json";
import {
  backroomManifestSchema,
  parseBackroomCatalogue,
} from "../src/core/platform-room-seed-manifest";

describe("backroom manifest text", () => {
  it("refuses a custodian, service or stage text of only blank-rendering characters", () => {
    const catalogue = structuredClone(source) as {
      manifests: Array<Record<string, any>>;
    };
    const manifest = catalogue.manifests[0];
    expect(backroomManifestSchema.safeParse(manifest).success).toBe(true);
    const blank = "\u200b\u2800\u115f";
    for (const mutate of [
      (m: Record<string, any>) => { m.custodian.name = blank; },
      (m: Record<string, any>) => { m.custodian.persona = blank; },
      (m: Record<string, any>) => { m.custodian.duties = [blank]; },
      (m: Record<string, any>) => { m.services[0].title = blank; },
      (m: Record<string, any>) => {
        m.services[0].permitted_outputs_and_rights.outputs = [blank];
      },
      (m: Record<string, any>) => {
        m.services[0].verification_predicate.acceptance = blank;
      },
    ]) {
      const copy = structuredClone(manifest);
      mutate(copy);
      expect(backroomManifestSchema.safeParse(copy).success).toBe(false);
    }
    expect(parseBackroomCatalogue(source).manifests).toHaveLength(111);
  });
});
