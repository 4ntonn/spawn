// These predicates inspect a copy; they never rewrite stored text or identifiers.
// Default-ignorables cover joiners, variation selectors and Hangul fillers.
// White_Space includes NEXT LINE, which JavaScript trim() does not remove.
const BLANK_RENDERING =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{Cc}\p{Cf}\u2800]/gu;
export function hasVisibleText(value: string): boolean {
  return value.replace(BLANK_RENDERING, "").length > 0;
}
// Labels need content beyond isolated nonspacing/enclosing marks. Combining
// marks attached to text remain untouched, and spacing marks (Mc) remain valid.
export function hasVisibleLabel(value: string): boolean {
  return hasVisibleText(value.replace(/[\p{Mn}\p{Me}]/gu, ""));
}
