// These predicates inspect a copy; they never rewrite stored text or identifiers.
// Default-ignorables cover joiners, variation selectors and Hangul fillers.
// White_Space includes NEXT LINE, which JavaScript trim() does not remove.
// Explicit fillers (U+2800, U+115F/U+1160/U+3164/U+FFA0, U+FFFC,
// U+FFF9..U+FFFB, U+13430..U+1343F), lone surrogates (\p{Cs}), private-use
// (\p{Co}) and noncharacters (\p{Noncharacter_Code_Point}) have no glyph of
// their own, so text made solely of them renders as nothing.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Noncharacter_Code_Point}\u2800\u115f\u1160\u3164\uffa0\uFFFC\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
export function hasVisibleText(value: string): boolean {
  return value.replace(BLANK_RENDERING, "").length > 0;
}
// Labels need content beyond isolated nonspacing/enclosing marks. Combining
// marks attached to text remain untouched, and spacing marks (Mc) remain valid.
export function hasVisibleLabel(value: string): boolean {
  return hasVisibleText(value.replace(/[\p{Mn}\p{Me}]/gu, ""));
}
