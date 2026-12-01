import { test } from "vitest";
import { missionCases } from "./fixtures/research-mission-v2-cases.mjs";
for (const [name,run] of missionCases()) test(name,run);
