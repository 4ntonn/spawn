import { describe, expect, it } from "vitest";
import { contentWorkflowSource } from "../../../src/api/contentWorkflowSchemas";

const digest = `sha256:${"a".repeat(64)}`;
const source = (outputs: unknown[]) => ({
  run_id: "run-1",
  pipeline_id: "pipeline-1",
  run_revision: 1,
  review_id: "review-1",
  review_hash: digest,
  run_updated_at: "2026-12-01T00:00:00Z",
  outputs,
});
const generated = (node_id: string, artifact_ids: string[]) => ({
  node_id,
  kind: "generated_artifacts" as const,
  artifact_ids,
});

describe("contentWorkflowSource artifact ownership", () => {
  it("accepts distinct artifacts per node and repeated local digests", () => {
    expect(
      contentWorkflowSource.safeParse(
        source([generated("n1", ["art-1"]), generated("n2", ["art-2"])]),
      ).success,
    ).toBe(true);
    // Two clips can legitimately render byte-identical output; a shared
    // digest is not a shared artifact identity.
    expect(
      contentWorkflowSource.safeParse(
        source([
          { node_id: "c1", kind: "browser_reported_local", sha256: digest },
          { node_id: "c2", kind: "browser_reported_local", sha256: digest },
        ]),
      ).success,
    ).toBe(true);
  });

  it("rejects one generated artifact claimed by two nodes", () => {
    const parsed = contentWorkflowSource.safeParse(
      source([generated("n1", ["art-1"]), generated("n2", ["art-1"])]),
    );
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]?.path).toEqual(["outputs"]);
    }
  });
});
