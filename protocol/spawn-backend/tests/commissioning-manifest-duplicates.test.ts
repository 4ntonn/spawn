import { describe, expect, it } from "vitest";
import { artifactManifestSchema } from "../src/commissioning/contracts";

const HASH = `sha256:${"a".repeat(64)}`;
const item = (deliverable_name: string, artifact_id: string) => ({
  deliverable_name,
  schema: "md_v1",
  artifact_id,
  artifact_revision: 1,
  content_hash: HASH,
  byte_length: 128,
  mime_type: "text/markdown",
  license_hash: HASH,
  provenance_hash: HASH,
});
const manifest = () => ({
  schema_version: "commission_manifest.v1" as const,
  order_id: "order_1",
  terms_hash: HASH,
  attempt_id: "attempt_1",
  executor_agent_id: "agent_1",
  executor_agent_version: 1,
  items: [item("report", "art_1"), item("summary", "art_2")],
  checks: [
    { acceptance_test: "includes methodology", passed: true, evidence_hash: HASH },
    { acceptance_test: "cites sources", passed: true, evidence_hash: HASH },
  ],
});

describe("commissioning manifest uniqueness", () => {
  it("accepts distinct deliverables, artifacts and checks", () => {
    expect(artifactManifestSchema.safeParse(manifest()).success).toBe(true);
  });

  it("refuses a repeated deliverable, artifact or acceptance check", () => {
    const dupDeliverable = manifest();
    dupDeliverable.items.push(item("report", "art_3"));
    expect(artifactManifestSchema.safeParse(dupDeliverable).success).toBe(false);
    const dupArtifact = manifest();
    dupArtifact.items.push(item("appendix", "art_1"));
    expect(artifactManifestSchema.safeParse(dupArtifact).success).toBe(false);
    const dupCheck = manifest();
    dupCheck.checks.push({
      acceptance_test: "includes methodology",
      passed: false,
      evidence_hash: HASH,
    });
    expect(artifactManifestSchema.safeParse(dupCheck).success).toBe(false);
  });

  it("refuses a padded respelling of one acceptance check", () => {
    const padded = manifest();
    padded.checks[1] = {
      acceptance_test: " includes methodology ",
      passed: false,
      evidence_hash: HASH,
    };
    expect(artifactManifestSchema.safeParse(padded).success).toBe(false);
  });

  it("round-trips a single padded check verbatim beside a distinct one", () => {
    const single = manifest();
    single.checks[0] = {
      acceptance_test: " includes methodology ",
      passed: true,
      evidence_hash: HASH,
    };
    const parsed = artifactManifestSchema.safeParse(single);
    expect(parsed.success).toBe(true);
    if (parsed.success)
      expect(parsed.data.checks[0].acceptance_test).toBe(
        " includes methodology ",
      );
  });
});
