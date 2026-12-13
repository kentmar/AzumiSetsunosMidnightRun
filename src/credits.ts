// Earned Credits: the in-game currency that will convert to discounts in the
// Azumi Setsuno store (100 Credits = $1.00, ~1 hour of play ≈ $1).
//
// The server ledger (server/app.ts) is the source of truth: grants are sent as
// { kind, ref } and the server decides the amount, cap and idempotency. The
// local copy is a display mirror, and the whole balance when the API is
// unreachable (plain `vite` dev / offline) — that offline balance is imported
// once (capped) the first time this browser reaches the server.

import { api, type Me } from './api';
import { partForEvent } from '../shared/parts';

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
const KEY_IMPORTED = 'nightrun-credits-imported';

interface Save {
  balance: number;
  day: string;
  earnedToday: number;
  /** offline garage mirror (the server's garage wins once online) */
  garage?: string[];
  sets?: number;
}

export type EarnKind = 'sprint_set' | 'daily_first' | 'streak' | 'endurance_lap' | 'endurance_finish';

export class CreditWallet {
  private s: Save;
  /** true once the server answered: balance is server-backed */
  online = false;
  me: Me | null = null;
  /** fired whenever the server reports a new state */
  onSync?: (me: Me) => void;
  /** a restoration part was just awarded */
  onPart?: (partId: string) => void;

  constructor() {
    let s: Save | null = null;
    try { s = JSON.parse(localStorage.getItem(KEY) ?? 'null'); } catch { /* fresh */ }
    this.s = s && Number.isFinite(s.balance) ? s : { balance: 0, day: localDateKey(), earnedToday: 0 };
  }

  get balance() { return this.online && this.me ? this.me.balance : this.s.balance; }
  get licensed() { return !!this.me?.player.licensed; }
  get garage(): string[] { return this.online && this.me ? this.me.garage : (this.s.garage ?? []); }
  get setsCleared(): number { return this.online && this.me ? this.me.setsCleared : (this.s.sets ?? 0); }

  /** start (or resume) the server session; safe to call again after sign-in/out */
  async connect(): Promise<void> {
    try {
      this.apply(await api.session());
      // pre-backend Credits from this browser: import once, server-capped
      if (this.s.balance > 0 && localStorage.getItem(KEY_IMPORTED) !== '1') {
        const r = await api.earn('legacy_import', 'v1', this.s.balance);
        localStorage.setItem(KEY_IMPORTED, '1');
        this.apply(r);
      }
    } catch {
      this.online = false; // keep playing on the local balance
    }
  }

  /** server state arrived (session, earn, sign-in) */
  apply(me: Me) {
    this.online = true;
    this.me = me;
    this.onSync?.(me);
  }

  /**
   * Pay out. Returns the optimistic amount (clipped to today's cap) for the
   * popup right away; the server's answer then corrects the balance.
   */
  earn(kind: EarnKind, amount: number, ref?: string, detail?: number): number {
    if (this.online && this.me) {
      const room = Math.max(0, this.me.dailyCap - this.me.earnedToday);
      const paid = Math.min(amount, room);
      if (paid > 0) {
        this.me = { ...this.me, balance: this.me.balance + paid, earnedToday: this.me.earnedToday + paid };
      }
      api.earn(kind, ref, detail).then((r) => {
        this.apply(r);
        if (r.part) this.onPart?.(r.part);
      }).catch(() => { /* next sync corrects */ });
      return paid;
    }
    // offline: same award rules, held on this device
    if (kind === 'sprint_set') this.s.sets = (this.s.sets ?? 0) + 1;
    const part = partForEvent(kind, this.s.garage ?? [], this.s.sets ?? 0);
    if (part) {
      this.s.garage = [...(this.s.garage ?? []), part.id];
      this.persist();
      queueMicrotask(() => this.onPart?.(part.id));
    }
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
