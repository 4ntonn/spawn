import { describe, expect, it } from "vitest";
import {
  monidExternalToolPortVersion,
  monidExternalToolPortVersions,
  negotiateExternalToolPortVersion,
  workDecisionCapabilities,
} from "../src/core/native-work-requirement";

describe("native-work capability and port-version lists", () => {
  it("cannot be widened through their exports", () => {
    expect(Object.isFrozen(workDecisionCapabilities)).toBe(true);
    expect(Object.isFrozen(monidExternalToolPortVersions)).toBe(true);
    expect(() =>
      (workDecisionCapabilities as unknown as string[]).push("admin.all"),
    ).toThrow(TypeError);
    expect(() =>
      (monidExternalToolPortVersions as unknown as string[]).push("evil.v2"),
    ).toThrow(TypeError);
    expect([...workDecisionCapabilities]).toEqual([
      "research.cited_findings",
      "coding.diff_review",
      "art.image_generate",
      "video.render",
    ]);
    expect([...monidExternalToolPortVersions]).toEqual([
      monidExternalToolPortVersion,
    ]);
  });

  it("still negotiates only the known port version", () => {
    expect(
      negotiateExternalToolPortVersion(
        [monidExternalToolPortVersion],
        monidExternalToolPortVersion,
      ),
    ).toBe(monidExternalToolPortVersion);
    expect(() =>
      negotiateExternalToolPortVersion(["evil.v2"], "evil.v2"),
    ).toThrow("MONID_EXTERNAL_TOOL_PORT_VERSION_NOT_SUPPORTED");
  });
});
