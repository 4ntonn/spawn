import { DomainError, type SqlLike } from "../common.ts";
import { BullObservationQueue } from "./bull-observation-queue.ts";
import { BullOriginalRecoverySource, runBullOriginalObservation } from "./bull-original-recovery.ts";

const events = ["agreement.created", "agreement.action_needed", "agreement.ready", "agreement.released", "agreement.refunded"] as const;
const chains = ["base", "robinhood", "arc", "elysium", "solana"] as const;
type Hint = { event: typeof events[number]; chain: typeof chains[number]; agreementId: string };

function validHint(raw: unknown): raw is Hint {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return false;
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).length !== 3 || !Object.hasOwn(v, "event") || !Object.hasOwn(v, "chain") || !Object.hasOwn(v, "agreementId") ||
      !events.includes(v.event as Hint["event"]) || !chains.includes(v.chain as Hint["chain"]) ||
      typeof v.agreementId !== "string") return false;
  return v.chain === "solana" ? /^[1-9A-HJ-NP-Za-km-z]{32,44}(:\d{1,20})?$/.test(v.agreementId) : /^[1-9]\d{0,77}$/.test(v.agreementId);
}
function ms(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError("Invalid Bull recovery clock or interval");
  return n;
}
function interval(n: number) {
  if (ms(n) === 0) throw new RangeError("Invalid Bull recovery interval");
  return n;
}
function future(now: number, delay: number) { return ms(now + delay); }

export type BullRecoveryRuntimePolicy = {
  sweepIntervalMs: number;
  pageIntervalMs: number;
  errorRetryMs: number;
  maxPage: number;
};
type Observe = Parameters<typeof runBullOriginalObservation>[2];
/** Must ensure an alarm no later than this time, preserving earlier unrelated
 * deadlines in the host's existing alarm authority. No separate worker or timer. */
type Arm = (atMs: number) => Promise<void>;

/** Controller for the existing canonical queue and verifier. Call bootstrap
 * when mounting the shared host and tick from its ordinary alarm dispatcher.
 * No watcher registration, signer, broadcast or financial state mutation here. */
export class BullRecoveryRuntime {
  private readonly sql: SqlLike;
  private readonly queue: BullObservationQueue;
  private readonly source: BullOriginalRecoverySource;
  private readonly policy: BullRecoveryRuntimePolicy;
  constructor(sql: SqlLike, queue: BullObservationQueue, source: BullOriginalRecoverySource, policy: BullRecoveryRuntimePolicy) {
    for (const n of [policy.sweepIntervalMs, policy.pageIntervalMs, policy.errorRetryMs, policy.maxPage]) interval(n);
    if (policy.maxPage > 256) throw new RangeError("Bull recovery page too large");
    this.sql = sql; this.queue = queue; this.source = source; this.policy = {...policy};
    sql.exec("CREATE TABLE IF NOT EXISTS bull_obs_runtime(id INTEGER PRIMARY KEY CHECK(id=1),next_sweep_at INTEGER NOT NULL)");
    sql.exec("INSERT OR IGNORE INTO bull_obs_runtime VALUES(1,0)");
  }
  private nextSweepAt() {
    const row = Array.from(this.sql.exec<{ next_sweep_at: unknown }>("SELECT next_sweep_at FROM bull_obs_runtime WHERE id=1"))[0];
    if (!row || typeof row.next_sweep_at !== "number" ||
        !Number.isSafeInteger(row.next_sweep_at) || row.next_sweep_at < 0)
      throw new DomainError("BULL_OBS_RUNTIME_CORRUPT", 500);
    return row.next_sweep_at;
  }
  nextWakeAt(now: number) {
    ms(now);
    return Math.max(now, Math.min(this.nextSweepAt(), this.queue.nextWakeAt(now) ?? Number.MAX_SAFE_INTEGER));
  }
  async bootstrap(now: number, arm: Arm) {
    await arm(this.nextWakeAt(now));
  }
  /** This accepts a normalized UNTRUSTED hint, not Bull's unspecified raw
   * data payload. Host ingress must bound/decode/rate-limit the actual wire
   * envelope, return the same response for known and unknown references, and
   * never expose this internal result to a public caller. */
  async hint(raw: unknown, now: number, arm: Arm) {
    ms(now);
    if (!validHint(raw)) return "ignored" as const;
    const original = this.source.lookupAgreement(raw.chain, raw.agreementId);
    if (!original || original.disposition !== "eligible") return "ignored" as const;
    const result = this.queue.wake(original.orderId, original.roomId, now);
    await arm(this.nextWakeAt(now));
    return result;
  }
  async tick(now: () => number, arm: Arm, observe: Observe) {
    const started = ms(now());
    const due = this.nextWakeAt(started);
    // An earlier shared alarm or a previous crash backup need not start a
    // polling loop while this runtime has no due work.
    if (due > started) {
      await arm(due);
      return { sweep: null, result: "idle" as const, nextAt: due };
    }
    // Arm a recovery wake before doing any work so a killed invocation cannot
    // depend on its finally block to recover. The host merges this deadline.
    await arm(future(started, this.policy.errorRetryMs));
    try {
      let sweep: ReturnType<BullObservationQueue["sweep"]> | null = null;
      if (this.nextSweepAt() <= started) {
        sweep = this.queue.sweep(this.source.page.bind(this.source), started, this.policy.maxPage);
        const delay = sweep.wrapped ? this.policy.sweepIntervalMs : this.policy.pageIntervalMs;
        this.sql.exec("UPDATE bull_obs_runtime SET next_sweep_at=max(next_sweep_at,?) WHERE id=1", future(started, delay));
      }
      const result = await runBullOriginalObservation(this.queue, this.source, async (orderId, current) => {
        // A durable lease already exists; arrange recovery before the async
        // verifier starts. Recheck its fence after the asynchronous alarm arm.
        await arm(this.nextWakeAt(ms(now())));
        if (!current()) return "retry";
        return observe(orderId, current);
      }, now);
      const nextAt = this.nextWakeAt(ms(now()));
      await arm(nextAt);
      return { sweep, result, nextAt };
    } catch (error) {
      try { await arm(Math.max(future(ms(now()), this.policy.errorRetryMs), this.nextWakeAt(ms(now())))); }
      catch (alarmError) { throw new AggregateError([error, alarmError], "Bull recovery and alarm arm failed"); }
      throw error;
    }
  }
}

/** Only a retained verified registration receipt can establish watch health.
 * Missing expiry is unknown; this does not mint or renew a signed request. */
export function bullWatchReadiness(expiresAtMs: number | null, now: number, renewalWindowMs: number) {
  ms(now); interval(renewalWindowMs);
  if (expiresAtMs === null) return "unknown" as const;
  ms(expiresAtMs);
  if (expiresAtMs <= now) return "expired" as const;
  return expiresAtMs - now <= renewalWindowMs ? "renewal_due" as const : "active" as const;
}
