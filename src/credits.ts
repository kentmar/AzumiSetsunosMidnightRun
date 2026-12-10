// Earned Credits: the in-game currency that will convert to discounts in the
// Azumi Setsuno store (100 Credits = $1.00, ~1 hour of play ≈ $1).
//
// PROVISIONAL: until the server ledger + DMV license exist, the balance lives
// in localStorage and cannot be redeemed. Anything here can be edited by the
// player, so nothing may ever be redeemed from this number directly — the
// server will re-derive earnings when the ledger ships (see docs/PRD.md §04a).

/** local YYYY-MM-DD (kept here, not imported from daily.ts, which imports us) */
function localDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** earn rates per activity (PRD §04a); re-tune from beta data */
export const EARN = {
  /** a full arcade checkpoint set (~1.5–2 min) */
  sprintSet: 2,
  /** first Daily Route clear of the day */
  dailyFirstClear: 15,
  /** streak milestones: consecutive cleared days -> bonus */
  streak: { 3: 10, 7: 25, 14: 50, 30: 100 } as Record<number, number>,
};
/** most Credits one driver can earn per local day */
export const DAILY_CAP = 200;
export const CREDITS_PER_DOLLAR = 100;

const KEY = 'nightrun-credits-v1';

interface Save {
  balance: number;
  day: string;
  earnedToday: number;
}

export class CreditWallet {
  private s: Save;

  constructor() {
    let s: Save | null = null;
    try { s = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* fresh */ }
    this.s = s && Number.isFinite(s.balance) ? s : { balance: 0, day: localDateKey(), earnedToday: 0 };
  }

  get balance() { return this.s.balance; }

  /** Credits still earnable today under the cap */
  get remainingToday() {
    this.rollDay();
    return Math.max(0, DAILY_CAP - this.s.earnedToday);
  }

  /** pay out (clipped to today's cap); returns what was actually credited */
  earn(amount: number): number {
    this.rollDay();
    const paid = Math.max(0, Math.min(amount, DAILY_CAP - this.s.earnedToday));
    if (paid > 0) {
      this.s.balance += paid;
      this.s.earnedToday += paid;
      this.persist();
    }
    return paid;
  }

  private rollDay() {
    const today = localDateKey();
    if (this.s.day !== today) {
      this.s.day = today;
      this.s.earnedToday = 0;
    }
  }

  private persist() {
    try { localStorage.setItem(KEY, JSON.stringify(this.s)); } catch { /* private window */ }
  }
}

/** "$1.23" for a Credit amount */
export function creditsToDollars(n: number): string {
  return `$${(n / CREDITS_PER_DOLLAR).toFixed(2)}`;
}
