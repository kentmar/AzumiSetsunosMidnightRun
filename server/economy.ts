// Server-side Credit rules. The client (src/credits.ts) mirrors these for
// display, but only these values are ever written to the ledger.

/** 100 Credits = $1.00 off (PRD §04a) */
export const DAILY_CAP = 200;

export interface EarnRule {
  /** fixed payout, or a function of the client-supplied detail */
  amount: number | ((detail: number) => number);
  /** minimum seconds between two grants of this kind (no `ref` from client) */
  minInterval?: number;
  /** client supplies a ref (e.g. date) that makes the grant once-only */
  once?: boolean;
  /** counts toward the daily cap */
  capped: boolean;
}

const STREAK: Record<number, number> = { 3: 10, 7: 25, 14: 50, 30: 100 };

export const EARN_RULES: Record<string, EarnRule> = {
  // a full arcade checkpoint set takes ~1.5–2 min of driving
  sprint_set: { amount: 2, minInterval: 40, capped: true },
  // first Daily Route clear for a date (ref = date)
  daily_first: { amount: 15, once: true, capped: true },
  // streak milestone (detail = streak length, ref = date)
  streak: { amount: (n) => STREAK[n] ?? 0, once: true, capped: true },
  // a lap of the Midtown Night Loop is ~8.9 km: can't be under ~80 s
  endurance_lap: { amount: 8, minInterval: 80, capped: true },
  // finish bonus, once per date (ref = date)
  endurance_finish: { amount: 25, once: true, capped: true },
  // one-time import of a pre-backend local balance (detail = amount, capped)
  legacy_import: { amount: (n) => Math.max(0, Math.min(DAILY_CAP, Math.floor(n))), once: true, capped: false },
};

/** plausibility floor per board (seconds): faster than this is rejected */
export const MIN_RACE_TIME: Record<string, number> = {
  endurance: 8 * 60, // ~25 km
  daily: 20,
};
