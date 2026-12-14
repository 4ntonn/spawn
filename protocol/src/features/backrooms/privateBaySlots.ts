export const privateBayLayout = "0e3e855636671597da6821a433803c55d9cec9860667d3535897d7ce115f462b";

// SHA-256 of { layout, routes: preview path digest, slots: ordered eligible IDs }.
export const privateBayEligibility = "236f045fc698cf8ae6a2a4ae32f0e079fb3df303a5424c79e3a07d2e83bed918";

// T03 tests static geometry. The ten exclusions preserve the clearance of
// the additional runtime previews; see observatory-private-mount.test.mjs.
const reserved = new Set([
  "C01-P01", "C01-P02", "C01-P03", "C01-P04", "C01-P06", "C01-P08",
  "C04-P04", "C06-P04", "C06-P12", "C10-P12",
]);
const reviewed = new Map<string, readonly string[]>();
for (let campus = 1; campus <= 11; campus++) {
  const id = "C" + String(campus).padStart(2, "0");
  const slots = Array.from({ length: 16 }, (_, index) => id + "-P" + String(index + 1).padStart(2, "0"));
  reviewed.set(id, Object.freeze(slots.filter(slot => !reserved.has(slot))));
}

export function privateBaySlots(campus: string): readonly string[] {
  return reviewed.get(campus) ?? [];
}
