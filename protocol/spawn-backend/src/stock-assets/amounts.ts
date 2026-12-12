import {
  decimalAmountSchema,
  exactRatioSchema,
  positiveRatioSchema,
  stockDecimalsSchema,
  stockMultiplierScheduleSchema,
  stockRawAmountSchema,
  type DecimalAmount,
  type ExactRatio,
  type StockAmountContext,
  type StockMultiplierSchedule,
} from "./contracts.js";

export type { StockAmountContext } from "./contracts.js";

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
}

function ratio(numerator: bigint, denominator: bigint): ExactRatio {
  if (denominator <= 0n || numerator < 0n)
    throw new Error("STOCK_RATIO_INVALID");
  const divisor = gcd(numerator, denominator);
  const result = {
    numerator: (numerator / divisor).toString(),
    denominator: (denominator / divisor).toString(),
  };
  if (!exactRatioSchema.safeParse(result).success)
    throw new Error("STOCK_RATIO_OUT_OF_RANGE");
  return result;
}

/** Bounded exact fractions. Callers must persist the event-time multiplier, not reprice history with a current one. */
export function normalizeRatio(value: ExactRatio): ExactRatio {
  const parsed = exactRatioSchema.parse(value);
  return ratio(BigInt(parsed.numerator), BigInt(parsed.denominator));
}

export function decimalToRatio(value: DecimalAmount): ExactRatio {
  const parsed = decimalAmountSchema.parse(value);
  return ratio(BigInt(parsed.coefficient), 10n ** BigInt(parsed.scale));
}

export function multiplyRatios(a: ExactRatio, b: ExactRatio): ExactRatio {
  const left = exactRatioSchema.parse(a),
    right = exactRatioSchema.parse(b);
  return ratio(
    BigInt(left.numerator) * BigInt(right.numerator),
    BigInt(left.denominator) * BigInt(right.denominator),
  );
}

export function divideRatios(a: ExactRatio, b: ExactRatio): ExactRatio {
  const left = exactRatioSchema.parse(a),
    right = positiveRatioSchema.parse(b);
  return ratio(
    BigInt(left.numerator) * BigInt(right.denominator),
    BigInt(left.denominator) * BigInt(right.numerator),
  );
}

export function compareRatios(a: ExactRatio, b: ExactRatio): -1 | 0 | 1 {
  const left = exactRatioSchema.parse(a),
    right = exactRatioSchema.parse(b);
  const lhs = BigInt(left.numerator) * BigInt(right.denominator),
    rhs = BigInt(right.numerator) * BigInt(left.denominator);
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
}

function scaledCoefficient(
  value: ExactRatio,
  scale: number,
  roundUp: boolean,
): DecimalAmount {
  const parsed = exactRatioSchema.parse(value);
  stockDecimalsSchema.parse(scale);
  const numerator = BigInt(parsed.numerator) * 10n ** BigInt(scale),
    denominator = BigInt(parsed.denominator);
  const coefficient =
    numerator / denominator +
    (roundUp && numerator % denominator !== 0n ? 1n : 0n);
  const result = { coefficient: coefficient.toString(), scale };
  if (!decimalAmountSchema.safeParse(result).success)
    throw new Error("STOCK_DECIMAL_OUT_OF_RANGE");
  return result;
}

export function ratioToDecimalFloor(
  value: ExactRatio,
  scale: number,
): DecimalAmount {
  return scaledCoefficient(value, scale, false);
}

export function ratioToDecimalCeil(
  value: ExactRatio,
  scale: number,
): DecimalAmount {
  return scaledCoefficient(value, scale, true);
}

export function effectiveMultiplier(
  schedule: StockMultiplierSchedule,
  at_ms: number,
): ExactRatio {
  const parsed = stockMultiplierScheduleSchema.parse(schedule);
  if (!Number.isSafeInteger(at_ms) || at_ms < parsed.active.effective_from_ms)
    throw new Error("STOCK_MULTIPLIER_HISTORY_UNAVAILABLE");
  return normalizeRatio(
    parsed.pending !== null && at_ms >= parsed.pending.effective_from_ms
      ? parsed.pending.value
      : parsed.active.value,
  );
}

/** raw / 10^decimals × multiplier; no intermediate display rounding. */
export function rawToScaledQuantity(
  raw: string,
  context: StockAmountContext,
): ExactRatio {
  const amount = stockRawAmountSchema.parse(raw);
  const decimals = stockDecimalsSchema.parse(context.decimals);
  const multiplier = positiveRatioSchema.parse(context.multiplier);
  return ratio(
    BigInt(amount) * BigInt(multiplier.numerator),
    10n ** BigInt(decimals) * BigInt(multiplier.denominator),
  );
}

/** Round down once at the raw-unit boundary. A cap violation rejects; it never silently changes the order. */
export function scaledQuantityToRawFloor(
  quantity: DecimalAmount,
  context: StockAmountContext,
  maxRaw?: string,
): string {
  const amount = decimalAmountSchema.parse(quantity);
  const decimals = stockDecimalsSchema.parse(context.decimals);
  const multiplier = positiveRatioSchema.parse(context.multiplier);
  const numerator =
    BigInt(amount.coefficient) *
    10n ** BigInt(decimals) *
    BigInt(multiplier.denominator);
  const denominator =
    10n ** BigInt(amount.scale) * BigInt(multiplier.numerator);
  const raw = numerator / denominator;
  if (maxRaw !== undefined && raw > BigInt(stockRawAmountSchema.parse(maxRaw)))
    throw new Error("STOCK_RAW_INPUT_CAP_EXCEEDED");
  if (!stockRawAmountSchema.safeParse(raw.toString()).success)
    throw new Error("STOCK_RAW_AMOUNT_OUT_OF_RANGE");
  return raw.toString();
}

/** Displayed quantity multiplies by the scale multiplier; the price per displayed unit divides by it. */
export function unscaledUnitPriceToScaledUnitPrice(
  price: ExactRatio,
  multiplier: ExactRatio,
): ExactRatio {
  return divideRatios(price, positiveRatioSchema.parse(multiplier));
}

export function scaledUnitPriceToUnscaledUnitPrice(
  price: ExactRatio,
  multiplier: ExactRatio,
): ExactRatio {
  return multiplyRatios(price, positiveRatioSchema.parse(multiplier));
}

/** Decode the exact positive IEEE754 value stored by Token-2022. Never round it through a JS number. */
export function multiplierFromF64Le(bytes: Uint8Array): ExactRatio {
  if (bytes.byteLength !== 8)
    throw new Error("STOCK_MULTIPLIER_ENCODING_INVALID");
  const bits = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).getBigUint64(0, true);
  const sign = bits >> 63n,
    exponent = (bits >> 52n) & 0x7ffn,
    fraction = bits & ((1n << 52n) - 1n);
  if (
    sign !== 0n ||
    exponent === 0x7ffn ||
    (exponent === 0n && fraction === 0n)
  )
    throw new Error("STOCK_MULTIPLIER_INVALID");
  const significand = exponent === 0n ? fraction : (1n << 52n) | fraction;
  const power = exponent === 0n ? -1074n : exponent - 1075n;
  return power < 0n
    ? ratio(significand, 1n << -power)
    : ratio(significand << power, 1n);
}
