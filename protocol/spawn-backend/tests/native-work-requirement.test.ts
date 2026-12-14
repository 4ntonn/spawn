import { describe, expect, it } from "vitest";
import {
  externalToolPort,
  isExternalToolPort,
  monidExternalToolPortVersion,
  monidExternalToolPortVersions,
  nativeWorkRequirementAnalysis,
  negotiateExternalToolPortVersion,
} from "../src/core/native-work-requirement";

const digest = (ch: string) => `sha256:${ch.repeat(64)}`;

function port(overrides: Record<string, unknown> = {}) {
  return {
    version: monidExternalToolPortVersion,
    port_id: "port-01",
    room_id: "room-01",
    stage_id: "step-01",
    workflow_revision: digest("d"),
    requested_version: monidExternalToolPortVersion,
    supported_versions: [...monidExternalToolPortVersions],
    request_digest: digest("3"),
    ...overrides,
  };
}

describe("Monid external-tool port (M01)", () => {
  it("parses a valid versioned port", () => {
    const parsed = externalToolPort.parse(port());
    expect(parsed.version).toBe(monidExternalToolPortVersion);
    expect(parsed.room_id).toBe("room-01");
  });

  it("rejects an unknown port version and a malformed digest", () => {
    expect(() =>
      externalToolPort.parse(port({ version: "spawn.monid-external-tool-port.v2" })),
    ).toThrow();
    expect(() => externalToolPort.parse(port({ request_digest: "not-a-digest" }))).toThrow();
    expect(() => externalToolPort.parse(port({ supported_versions: [] }))).toThrow(); expect(isExternalToolPort(port())).toBe(true); expect(isExternalToolPort(port({ requested_version: "spawn.monid-external-tool-port.v2" }))).toBe(false); expect(isExternalToolPort(port({ supported_versions: ["other.v9"] }))).toBe(false); expect(isExternalToolPort(port({ supported_versions: [monidExternalToolPortVersion, monidExternalToolPortVersion] }))).toBe(false);
  });

  it("negotiates only a version both sides support", () => {
    expect(
      negotiateExternalToolPortVersion(
        monidExternalToolPortVersions,
        monidExternalToolPortVersion,
      ),
    ).toBe(monidExternalToolPortVersion);
    expect(() =>
      negotiateExternalToolPortVersion(
        monidExternalToolPortVersions,
        "spawn.monid-external-tool-port.v2",
      ),
    ).toThrow("MONID_EXTERNAL_TOOL_PORT_VERSION_NOT_SUPPORTED");
  });

  it("negotiates only a version this code knows, even when both sides list it", () => {
    expect(() =>
      negotiateExternalToolPortVersion(
        ["spawn.monid-external-tool-port.v2"],
        "spawn.monid-external-tool-port.v2",
      ),
    ).toThrow("MONID_EXTERNAL_TOOL_PORT_VERSION_NOT_SUPPORTED");
  });

  it("isExternalToolPort validates the whole port, not just its version", () => {
    expect(isExternalToolPort({ version: monidExternalToolPortVersion })).toBe(false);
    expect(isExternalToolPort({ ...port(), request_digest: "not-a-digest" })).toBe(false);
    expect(isExternalToolPort({ ...port(), supported_versions: [] })).toBe(false);
    expect(isExternalToolPort(port())).toBe(true);
  });

  it("never reads a retained v1 native requirement as an external-tool port", () => {
    const retained = nativeWorkRequirementAnalysis.parse({
      required_capabilities: ["research.cited_findings"],
      unmet_requirements: [],
      requires_additional_authority: false,
      rationale: "The supplied sources cover the question.",
    });
    expect(isExternalToolPort(retained)).toBe(false);
    expect(isExternalToolPort(port())).toBe(true);
    expect(isExternalToolPort({ version: "spawn.monid-external-tool-port.v2" })).toBe(false);
    expect(isExternalToolPort(null)).toBe(false);
  });

  it("rejects duplicate supported_versions and blank or whitespace-padded version strings", () => {
    expect(
      externalToolPort.safeParse(
        port({
          supported_versions: [
            monidExternalToolPortVersion,
            monidExternalToolPortVersion,
          ],
        }),
      ).success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(port({ requested_version: "   " })).success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(
        port({ requested_version: ` ${monidExternalToolPortVersion}` }),
      ).success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(port({ supported_versions: ["   "] })).success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(
        port({ requested_version: `\u200d${monidExternalToolPortVersion}` }),
      ).success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(port({ supported_versions: ["\u200d"] }))
        .success,
    ).toBe(false);
    expect(
      externalToolPort.safeParse(
        port({
          supported_versions: [
            monidExternalToolPortVersion,
            `\u200d${monidExternalToolPortVersion}`,
          ],
        }),
      ).success,
    ).toBe(false);
  });
});

describe("native work requirement analysis", () => {
    it("rejects blank-rendering-only unmet requirements and rationale", () => {
          const blank = "\u2800";
          const base = { required_capabilities: [], requires_additional_authority: true };
          expect(() => nativeWorkRequirementAnalysis.parse({ ...base, unmet_requirements: [blank], rationale: "Supplied sources suffice." })).toThrow();
          expect(() => nativeWorkRequirementAnalysis.parse({ ...base, unmet_requirements: [], rationale: blank })).toThrow();
          expect(
                  nativeWorkRequirementAnalysis.parse({ ...base, unmet_requirements: ["Needs web browsing"], rationale: "Launch \u2800flow needs browsing." }),
                ).toMatchObject({ rationale: "Launch \u2800flow needs browsing." });
    });
});
