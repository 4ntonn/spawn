import { describe, expect, it } from "vitest";
import { contentWorkflowCatalog } from "../../src/api/contentWorkflowSchemas";

const provider = (id: string) => ({
  id,
  name: `Provider ${id}`,
  delivery: "open_source" as const,
  status: "inspect_only" as const,
  summary: "Summary.",
  sources: [{ label: "Docs", url: "https://example.com/docs" }],
});
const moduleEntry = (id: string) => ({
  id,
  title: `Module ${id}`,
  deliverable: "Deliverable.",
  acceptance: "Acceptance.",
  status: "not_evaluated" as const,
});
const catalog = (over: Record<string, unknown> = {}) => ({
  catalog_version: "content-workflows-v1" as const,
  checked_at: "2026-12-08",
  native_presets: ["clip_highlights"],
  providers: [provider("comfyui")],
  modules: [moduleEntry("clip")],
  ...over,
});

describe("contentWorkflowCatalog canonical duplicates", () => {
  it("accepts distinct presets, providers and modules", () => {
    expect(contentWorkflowCatalog.safeParse(catalog()).success).toBe(true);
  });

  it("rejects the same preset, provider id or module id written two ways", () => {
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip one", "clip\tone"] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ providers: [provider("comfyui"), provider("comfyui\u200b")] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ modules: [moduleEntry("caf\u00e9"), moduleEntry("cafe\u0301")] }),
      ).success,
    ).toBe(false);
  });

  it("rejects compatibility spellings of the same preset, provider id or module id", () => {
    // Fullwidth letters, a circled digit and a vulgar fraction read as
    // the plain label, so each pair below is one entry written two ways.
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip one", "\uFF43lip one"] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ providers: [provider("comfyui1"), provider("comfyui\u2460")] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ modules: [moduleEntry("clip 1/2"), moduleEntry("clip \u00BD")] }),
      ).success,
    ).toBe(false);
  });

  it("rejects ids differing only by interlinear annotation anchors or Egyptian format controls", () => {
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ providers: [provider("comfyui"), provider("comfyui\uFFF9")] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip one", "clip\u{13430} one"] }),
      ).success,
    ).toBe(false);
  });
  it("accepts presets and ids that are different quantities", () => {
    // NFKC alone expands the mixed number 1\u00BD to 11\u20442 and
    // folds x\u00B2 and x\u2082 both to x2, refusing distinct
    // catalogue entries as duplicates.
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip 1\u00BD", "clip 11/2"] }),
      ).success,
    ).toBe(true);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ providers: [provider("x\u00B2"), provider("x\u2082")] }),
      ).success,
    ).toBe(true);
    // A circled or keycap whole digit is still a mixed number.
    for (const whole of ["\u2460", "1\ufe0f\u20e3"]) {
      expect(
        contentWorkflowCatalog.safeParse(
          catalog({ native_presets: [`clip ${whole}\u00BD`, "clip 1\u00BD"] }),
        ).success,
      ).toBe(false);
      expect(
        contentWorkflowCatalog.safeParse(
          catalog({ native_presets: [`clip ${whole}\u00BD`, "clip 11/2"] }),
        ).success,
      ).toBe(true);
    }
    // Circled zero U+24EA is outside circled 1-20: ①⓪½ is 10½.
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip \u2460\u24ea\u00BD", "clip 10\u00BD"] }),
      ).success,
    ).toBe(false);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip \u2460\u24ea\u00BD", "clip 101/2"] }),
      ).success,
    ).toBe(true);
    expect(
      contentWorkflowCatalog.safeParse(
        catalog({ native_presets: ["clip 1\u22152", "clip 1/2"] }),
      ).success,
    ).toBe(false);
  });
});
