// Thin client for the backend (server/app.ts, served at /api on the same origin).
// Every call fails soft: when the API is unreachable (plain `vite` dev, offline)
// the game keeps running on its local provisional balance.

import type {
  PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON,
} from '@simplewebauthn/browser';

export interface Me {
  player: {
    licensed: boolean; displayName: string | null; email: string | null;
    /** this license is the game's owner (server OWNER_EMAIL) */
    owner: boolean;
    /** owner's registered passkeys */
    passkeys: number;
  };
  /** GM open for this session until (unix ms), after a passkey check */
  gmUntil: number | null;
  balance: number;
  earnedToday: number;
  dailyCap: number;
  /** installed restoration parts (shared/parts.ts ids), in award order */
  garage: string[];
  /** accepted arcade checkpoint sets, all time */
  setsCleared: number;
  /** guest save expiry (unix ms); null for licensed drivers */
  expiresAt: number | null;
}

export interface BoardRow { name: string; time: number; you: boolean }

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api/${path}`, body === undefined
    ? { credentials: 'same-origin' }
    : {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const ct = res.headers.get('content-type') ?? '';
  // vite's dev server answers unknown paths with index.html: treat as "no API"
  if (!ct.includes('application/json')) throw new ApiError(0, 'api unavailable');
  const data = await res.json();
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `HTTP ${res.status}`);
  return data as T;
}

export const api = {
  session: () => call<Me>('session', {}),
  earn: (kind: string, ref?: string, detail?: number) =>
    call<Me & { paid: number; part: string | null }>('earn', { kind, ref, detail }),
  authStart: (email: string) => call<{ sent: boolean; devCode?: string }>('auth/start', { email }),
  authVerify: (email: string, code: string, displayName: string) =>
    call<Me & { claimed: number; returning: boolean }>('auth/verify', { email, code, displayName }),
  logout: () => call<{ ok: boolean }>('auth/logout', {}),
  race: (board: 'daily' | 'endurance', time: number, date?: string) =>
    call<{ ok: boolean; top: BoardRow[] }>('race', { board, time, date }),
  passkeyOptions: () => call<PublicKeyCredentialCreationOptionsJSON>('owner/passkey/options', {}),
  passkeyVerify: (r: unknown) => call<Me>('owner/passkey/verify', r),
  gmOptions: () => call<PublicKeyCredentialRequestOptionsJSON>('gm/options', {}),
  gmVerify: (r: unknown) => call<Me>('gm/verify', r),
  gmExit: () => call<Me>('gm/exit', {}),
  board: (board: 'daily' | 'endurance', date?: string) =>
    call<{ top: BoardRow[] }>(`leaderboard?board=${board}${date ? `&date=${date}` : ''}`),
};
