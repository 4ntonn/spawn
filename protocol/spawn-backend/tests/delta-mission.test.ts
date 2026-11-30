import { test } from "vitest";
import { deltaMissionCases } from "./fixtures/delta-mission.checks.mjs";

for (const [name, run] of deltaMissionCases()) test(name, run);
