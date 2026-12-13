/// <reference types="@cloudflare/workers-types" />
// Night Run: NYC backend (Cloudflare Pages Functions + D1).
//
//   POST /api/session          guest session (created on first visit) → me
//   POST /api/earn             { kind, ref?, detail? } → server decides payout
//   POST /api/auth/start       { email } → emails a 6-digit DMV code
//   POST /api/auth/verify      { email, code, displayName? } → license + claim guest
//   POST /api/auth/logout
//   POST /api/race             { board: 'daily'|'endurance', date?, time } (licensed)
//   GET  /api/leaderboard      ?board=daily&date=YYYY-MM-DD | ?board=endurance
//   POST /api/owner/passkey/options|verify   owner registers a passkey (license + OWNER_EMAIL)
//   POST /api/gm/options|verify              fresh passkey assertion → GM open for this session
//   POST /api/gm/exit
//
// Honest limits: the game simulates on the client, so earn/race calls are
// rate-limited, capped and idempotent — not proof of play. Server-side
// simulation arrives with multiplayer (PRD M1).

import { DAILY_CAP, EARN_RULES, MIN_RACE_TIME } from './economy';
import { partForEvent } from '../shared/parts';
import {
  generateAuthenticationOptions, generateRegistrationOptions,
  verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';

export interface Env {
  DB: D1Database;
  EMAIL_FROM?: string;
  RESEND_API_KEY?: string;
  /** local dev only: return the DMV code in the response instead of emailing */
  DEV_EMAIL_ECHO?: string;
  /** secret: the license email that owns GM (PRD G1). Unset = nobody */
  OWNER_EMAIL?: string;
}

const COOKIE = 'nr_session';
const GUEST_TTL = 7 * 24 * 3600e3;
const LICENSE_TTL = 180 * 24 * 3600e3;
const CODE_TTL = 10 * 60e3;
const CODE_ATTEMPTS = 5;
const GM_TTL = 4 * 3600e3;
const CHALLENGE_TTL = 5 * 60e3;

// ---------- helpers ----------

const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
const fail = (status: number, error: string) => json({ error }, status);

const utcDay = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);

function randomToken(bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function sha256(s: string): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}
function newId(): string {
  return 'p_' + randomToken(12);
}
function sixDigits(): string {
  const n = crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000;
  return String(n).padStart(6, '0');
}

function readCookie(req: Request, name: string): string | null {
  const c = req.headers.get('cookie') ?? '';
  for (const part of c.split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return decodeURIComponent(part.slice(i + 1));
  }
  return null;
}
function sessionCookie(req: Request, token: string, maxAgeMs: number): string {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${token}; Path=/api; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}${secure}`;
}
function clearCookie(req: Request): string {
  return sessionCookie(req, '', 0);
}

/** state-changing requests must come from our own pages */
function sameOrigin(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  try { return new URL(origin).host === new URL(req.url).host; } catch { return false; }
}

const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
function normEmail(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const e = s.trim().toLowerCase();
  return EMAIL_RE.test(e) ? e : null;
}
function cleanName(s: unknown): string | null {
  if (typeof s !== 'string') return null;
  const n = s.replace(/[^\p{L}\p{N} ._'-]/gu, '').trim().slice(0, 20);
  return n.length >= 2 ? n : null;
}

/** fixed-window limiter; false = over the limit */
async function rateOk(db: D1Database, key: string, limit: number, windowMs: number): Promise<boolean> {
  const now = Date.now();
  const row = await db.prepare('SELECT count, window_start FROM rate_limits WHERE key = ?').bind(key)
    .first<{ count: number; window_start: number }>();
  if (!row || now - row.window_start > windowMs) {
    await db.prepare('INSERT OR REPLACE INTO rate_limits (key, count, window_start) VALUES (?, 1, ?)').bind(key, now).run();
    return true;
  }
  if (row.count >= limit) return false;
  await db.prepare('UPDATE rate_limits SET count = count + 1 WHERE key = ?').bind(key).run();
  return true;
}

// ---------- sessions ----------

interface Session {
  tokenHash: string; playerId: string; kind: 'guest' | 'license'; expiresAt: number;
  gmUntil?: number | null; challenge?: string | null; challengeExpires?: number | null;
}

async function loadSession(env: Env, req: Request): Promise<Session | null> {
  const token = readCookie(req, COOKIE);
  if (!token) return null;
  const h = await sha256(token);
  const row = await env.DB.prepare(
    `SELECT s.player_id, s.kind, s.expires_at, s.gm_until, s.challenge, s.challenge_expires, p.merged_into
     FROM sessions s JOIN players p ON p.id = s.player_id WHERE s.token_hash = ?`
  ).bind(h).first<{
    player_id: string; kind: 'guest' | 'license'; expires_at: number; merged_into: string | null;
    gm_until: number | null; challenge: string | null; challenge_expires: number | null;
  }>();
  if (!row || row.expires_at < Date.now() || row.merged_into) return null;
  return {
    tokenHash: h, playerId: row.player_id, kind: row.kind, expiresAt: row.expires_at,
    gmUntil: row.gm_until, challenge: row.challenge, challengeExpires: row.challenge_expires,
  };
}

/** issue a new session; returns the Set-Cookie value */
async function issueSession(env: Env, req: Request, playerId: string, kind: 'guest' | 'license'): Promise<[string, number]> {
  const token = randomToken();
  const now = Date.now();
  const ttl = kind === 'guest' ? GUEST_TTL : LICENSE_TTL;
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, player_id, kind, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(await sha256(token), playerId, kind, now, now, now + ttl).run();
  return [sessionCookie(req, token, ttl), now + ttl];
}

/** guests slide: every visit pushes expiry 7 days out */
async function touch(env: Env, req: Request, s: Session): Promise<string | null> {
  const now = Date.now();
  if (s.kind !== 'guest') {
    await env.DB.prepare('UPDATE sessions SET last_seen = ? WHERE token_hash = ?').bind(now, s.tokenHash).run();
    return null;
  }
  s.expiresAt = now + GUEST_TTL;
  await env.DB.prepare('UPDATE sessions SET last_seen = ?, expires_at = ? WHERE token_hash = ?')
    .bind(now, s.expiresAt, s.tokenHash).run();
  const token = readCookie(req, COOKIE)!;
  return sessionCookie(req, token, GUEST_TTL);
}

async function balance(env: Env, playerId: string): Promise<number> {
  const r = await env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS b FROM ledger WHERE player_id = ?')
    .bind(playerId).first<{ b: number }>();
  return r?.b ?? 0;
}
async function earnedToday(env: Env, playerId: string): Promise<number> {
  const r = await env.DB.prepare(
    `SELECT COALESCE(SUM(amount), 0) AS e FROM ledger WHERE player_id = ? AND day = ?
     AND kind IN (${Object.entries(EARN_RULES).filter(([, r]) => r.capped).map(([k]) => `'${k}'`).join(',')})`
  ).bind(playerId, utcDay()).first<{ e: number }>();
  return r?.e ?? 0;
}

async function garage(env: Env, playerId: string): Promise<string[]> {
  const r = await env.DB.prepare('SELECT part_id FROM garage WHERE player_id = ? ORDER BY created_at')
    .bind(playerId).all<{ part_id: string }>();
  return (r.results ?? []).map((x) => x.part_id);
}
async function setsCleared(env: Env, playerId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE player_id = ? AND kind = 'sprint_set'")
    .bind(playerId).first<{ n: number }>();
  return r?.n ?? 0;
}

async function me(env: Env, s: Session) {
  const p = await env.DB.prepare('SELECT id, licensed_at, display_name FROM players WHERE id = ?')
    .bind(s.playerId).first<{ id: string; licensed_at: number | null; display_name: string | null }>();
  const email = await env.DB.prepare("SELECT subject FROM identities WHERE player_id = ? AND provider = 'email'")
    .bind(s.playerId).first<{ subject: string }>();
  const owner = !!p?.licensed_at && isOwnerEmail(env, email?.subject);
  const keys = owner
    ? (await env.DB.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE player_id = ?').bind(s.playerId).first<{ n: number }>())?.n ?? 0
    : 0;
  return {
    player: {
      licensed: !!p?.licensed_at,
      displayName: p?.display_name ?? null,
      email: email?.subject ?? null,
      owner,
      passkeys: keys,
    },
    gmUntil: s.gmUntil && s.gmUntil > Date.now() ? s.gmUntil : null,
    balance: await balance(env, s.playerId),
    garage: await garage(env, s.playerId),
    setsCleared: await setsCleared(env, s.playerId),
    earnedToday: await earnedToday(env, s.playerId),
    dailyCap: DAILY_CAP,
    expiresAt: s.kind === 'guest' ? s.expiresAt : null,
  };
}

// ---------- routes ----------

async function postSession(env: Env, req: Request): Promise<Response> {
  let s = await loadSession(env, req);
  let cookie: string | null;
  if (s) {
    cookie = await touch(env, req, s);
  } else {
    if (!(await rateOk(env.DB, `guest:${req.headers.get('cf-connecting-ip') ?? 'local'}`, 30, 3600e3))) {
      return fail(429, 'too many new sessions');
    }
    const id = newId();
    await env.DB.prepare('INSERT INTO players (id, created_at) VALUES (?, ?)').bind(id, Date.now()).run();
    const [c, exp] = await issueSession(env, req, id, 'guest');
    cookie = c;
    s = { tokenHash: '', playerId: id, kind: 'guest', expiresAt: exp };
  }
  return json(await me(env, s), 200, cookie ? { 'set-cookie': cookie } : {});
}

async function postEarn(env: Env, req: Request, s: Session): Promise<Response> {
  const body = await req.json<{ kind?: string; ref?: string; detail?: number }>().catch(() => ({}));
  const kind = String((body as { kind?: string }).kind ?? '');
  const rule = EARN_RULES[kind];
  if (!rule) return fail(400, 'unknown kind');
  // GM sessions never earn (PRD: GM runs don't pay or rank)
  if (gmOpen(s)) return json({ paid: 0, part: null, reason: 'gm', ...(await me(env, s)) });
  if (!(await rateOk(env.DB, `earn:${s.playerId}`, 60, 60e3))) return fail(429, 'slow down');

  const detail = Number((body as { detail?: number }).detail ?? 0);
  const now = Date.now();
  let ref: string;
  if (rule.once) {
    const r = String((body as { ref?: string }).ref ?? '').slice(0, 40);
    if (!/^[\w:.-]+$/.test(r)) return fail(400, 'bad ref');
    ref = `${kind}:${r}`;
  } else {
    // interval-limited kinds: measured on accepted events, not payouts
    const last = await env.DB.prepare(
      'SELECT MAX(created_at) AS t FROM events WHERE player_id = ? AND kind = ?'
    ).bind(s.playerId, kind).first<{ t: number | null }>();
    if (last?.t && now - last.t < (rule.minInterval ?? 0) * 1000) {
      return json({ paid: 0, part: null, reason: 'too soon', ...(await me(env, s)) });
    }
    ref = `${kind}:${now}`;
  }

  // the gate: each event is accepted once per player
  const ev = await env.DB.prepare('INSERT OR IGNORE INTO events (player_id, ref, kind, created_at) VALUES (?, ?, ?, ?)')
    .bind(s.playerId, ref, kind, now).run();
  if (!ev.meta.changes) return json({ paid: 0, part: null, reason: 'duplicate', ...(await me(env, s)) });

  // Credits (capped)
  let amount = typeof rule.amount === 'function' ? rule.amount(detail) : rule.amount;
  if (rule.capped) amount = Math.min(amount, Math.max(0, DAILY_CAP - (await earnedToday(env, s.playerId))));
  let paid = 0;
  if (amount > 0) {
    const res = await env.DB.prepare(
      'INSERT OR IGNORE INTO ledger (player_id, amount, kind, ref, day, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(s.playerId, amount, kind, ref, utcDay(now), now).run();
    paid = res.meta.changes ? amount : 0;
  }

  // restoration part (not capped: the cap is about money, parts are progress)
  const part = partForEvent(kind, await garage(env, s.playerId), await setsCleared(env, s.playerId));
  let awarded: string | null = null;
  if (part) {
    const g = await env.DB.prepare('INSERT OR IGNORE INTO garage (player_id, part_id, source, created_at) VALUES (?, ?, ?, ?)')
      .bind(s.playerId, part.id, ref, now).run();
    if (g.meta.changes) awarded = part.id;
  }
  return json({ paid, part: awarded, reason: amount > 0 ? undefined : 'cap', ...(await me(env, s)) });
}

async function postAuthStart(env: Env, req: Request): Promise<Response> {
  const body = await req.json<{ email?: string }>().catch(() => ({}));
  const email = normEmail((body as { email?: string }).email);
  if (!email) return fail(400, 'Enter a valid email address.');
  const ip = req.headers.get('cf-connecting-ip') ?? 'local';
  if (!(await rateOk(env.DB, `code:${email}`, 5, 3600e3)) || !(await rateOk(env.DB, `codeip:${ip}`, 20, 3600e3))) {
    return fail(429, 'Too many codes requested. Try again in an hour.');
  }
  const code = sixDigits();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT OR REPLACE INTO auth_codes (email, code_hash, expires_at, attempts, sent_at) VALUES (?, ?, ?, 0, ?)'
  ).bind(email, await sha256(`${email}:${code}`), now + CODE_TTL, now).run();

  if (env.RESEND_API_KEY) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from: env.EMAIL_FROM ?? 'Night Run DMV <dmv@azumisetsuno.com>',
        to: [email],
        subject: `Your Night Run DMV code: ${code}`,
        text: `Your NYC Public Library DMV code is ${code}.\n\nIt expires in 10 minutes. If you didn't ask for it, ignore this email.\n\n— Night Run: NYC · drive.azumisetsuno.com`,
      }),
    });
    if (!r.ok) return fail(502, 'Could not send the email. Try again shortly.');
    return json({ sent: true });
  }
  if (env.DEV_EMAIL_ECHO === '1') return json({ sent: true, devCode: code });
  return fail(503, 'The DMV desk is not open yet (email not configured).');
}

async function postAuthVerify(env: Env, req: Request, s: Session | null): Promise<Response> {
  const body = await req.json<{ email?: string; code?: string; displayName?: string }>().catch(() => ({})) as
    { email?: string; code?: string; displayName?: string };
  const email = normEmail(body.email);
  const code = String(body.code ?? '').replace(/\D/g, '');
  if (!email || code.length !== 6) return fail(400, 'Enter the 6-digit code.');

  const row = await env.DB.prepare('SELECT code_hash, expires_at, attempts FROM auth_codes WHERE email = ?')
    .bind(email).first<{ code_hash: string; expires_at: number; attempts: number }>();
  if (!row || row.expires_at < Date.now()) return fail(400, 'That code expired. Request a new one.');
  if (row.attempts >= CODE_ATTEMPTS) return fail(429, 'Too many tries. Request a new code.');
  if (row.code_hash !== (await sha256(`${email}:${code}`))) {
    await env.DB.prepare('UPDATE auth_codes SET attempts = attempts + 1 WHERE email = ?').bind(email).run();
    return fail(400, 'Wrong code.');
  }
  await env.DB.prepare('DELETE FROM auth_codes WHERE email = ?').bind(email).run();

  const now = Date.now();
  const existing = await env.DB.prepare("SELECT player_id FROM identities WHERE provider = 'email' AND subject = ?")
    .bind(email).first<{ player_id: string }>();
  let playerId: string;
  let claimed = 0;

  if (existing) {
    // returning license holder: sign in, and fold this browser's guest save in (once)
    playerId = existing.player_id;
    if (s && s.kind === 'guest' && s.playerId !== playerId) {
      claimed = await claimGuest(env, s.playerId, playerId);
    }
  } else if (s && s.kind === 'guest') {
    // first license: the guest record becomes the licensed player, nothing moves
    playerId = s.playerId;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO identities (provider, subject, player_id, created_at) VALUES ('email', ?, ?, ?)")
        .bind(email, playerId, now),
      env.DB.prepare('UPDATE players SET licensed_at = ?, display_name = ? WHERE id = ?')
        .bind(now, cleanName(body.displayName) ?? email.split('@')[0].slice(0, 20), playerId),
    ]);
  } else {
    // no guest session (or signed into another license): new licensed player
    playerId = newId();
    await env.DB.batch([
      env.DB.prepare('INSERT INTO players (id, created_at, licensed_at, display_name) VALUES (?, ?, ?, ?)')
        .bind(playerId, now, now, cleanName(body.displayName) ?? email.split('@')[0].slice(0, 20)),
      env.DB.prepare("INSERT INTO identities (provider, subject, player_id, created_at) VALUES ('email', ?, ?, ?)")
        .bind(email, playerId, now),
    ]);
  }

  // rotate: the old cookie dies, a fresh license session is issued
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.tokenHash).run();
  const [cookie, exp] = await issueSession(env, req, playerId, 'license');
  const sess: Session = { tokenHash: '', playerId, kind: 'license', expiresAt: exp };
  return json({ claimed, returning: !!existing, ...(await me(env, sess)) }, 200, { 'set-cookie': cookie });
}

/** move a guest's Credits, parts and bests into a license, exactly once */
async function claimGuest(env: Env, guestId: string, toId: string): Promise<number> {
  const mark = await env.DB.prepare('UPDATE players SET merged_into = ? WHERE id = ? AND merged_into IS NULL AND licensed_at IS NULL')
    .bind(toId, guestId).run();
  if (!mark.meta.changes) return 0;
  const amount = await balance(env, guestId);
  const now = Date.now();
  if (amount > 0) await env.DB.batch([
    env.DB.prepare(
      "INSERT OR IGNORE INTO ledger (player_id, amount, kind, ref, day, created_at) VALUES (?, ?, 'guest_claim', ?, ?, ?)"
    ).bind(toId, amount, `claim:${guestId}`, utcDay(now), now),
    env.DB.prepare(
      "INSERT OR IGNORE INTO ledger (player_id, amount, kind, ref, day, created_at) VALUES (?, ?, 'guest_claim', ?, ?, ?)"
    ).bind(guestId, -amount, `claimed_by:${toId}`, utcDay(now), now),
  ]);
  // parts and set progress follow the driver
  await env.DB.batch([
    env.DB.prepare(
      'INSERT OR IGNORE INTO garage (player_id, part_id, source, created_at) SELECT ?, part_id, source, created_at FROM garage WHERE player_id = ?'
    ).bind(toId, guestId),
    env.DB.prepare(
      "INSERT OR IGNORE INTO events (player_id, ref, kind, created_at) SELECT ?, ref, kind, created_at FROM events WHERE player_id = ? AND kind = 'sprint_set'"
    ).bind(toId, guestId),
  ]);
  // race bests follow the driver
  await env.DB.prepare(
    `INSERT INTO race_results (board, player_id, time, created_at)
       SELECT board, ?, time, created_at FROM race_results WHERE player_id = ?
     ON CONFLICT(board, player_id) DO UPDATE SET time = MIN(time, excluded.time)`
  ).bind(toId, guestId).run();
  return amount;
}

async function postLogout(env: Env, req: Request, s: Session | null): Promise<Response> {
  if (s) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.tokenHash).run();
  return json({ ok: true }, 200, { 'set-cookie': clearCookie(req) });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function postRace(env: Env, req: Request, s: Session): Promise<Response> {
  const body = await req.json<{ board?: string; date?: string; time?: number }>().catch(() => ({})) as
    { board?: string; date?: string; time?: number };
  const kind = body.board === 'daily' || body.board === 'endurance' ? body.board : null;
  const time = Number(body.time);
  if (!kind || !Number.isFinite(time)) return fail(400, 'bad result');
  if (kind === 'daily' && !DATE_RE.test(body.date ?? '')) return fail(400, 'bad date');
  if (s.kind !== 'license') return fail(403, 'Get your DMV license to post times.');
  if (gmOpen(s)) return fail(403, 'GM runs are not posted.');
  if (time < MIN_RACE_TIME[kind]) return fail(400, 'implausible time');
  if (!(await rateOk(env.DB, `race:${s.playerId}`, 20, 3600e3))) return fail(429, 'slow down');
  const board = kind === 'daily' ? `daily:${body.date}` : 'endurance';
  await env.DB.prepare(
    `INSERT INTO race_results (board, player_id, time, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(board, player_id) DO UPDATE SET time = MIN(time, excluded.time), created_at = excluded.created_at`
  ).bind(board, s.playerId, time, Date.now()).run();
  return json({ ok: true, ...(await leaderboard(env, board, s.playerId)) });
}

async function leaderboard(env: Env, board: string, playerId: string | null) {
  const top = await env.DB.prepare(
    `SELECT p.display_name AS name, r.time, r.player_id FROM race_results r
     JOIN players p ON p.id = r.player_id
     WHERE r.board = ? AND p.licensed_at IS NOT NULL ORDER BY r.time ASC LIMIT 10`
  ).bind(board).all<{ name: string; time: number; player_id: string }>();
  return {
    board,
    top: (top.results ?? []).map((r) => ({ name: r.name ?? 'DRIVER', time: r.time, you: r.player_id === playerId })),
  };
}

async function getLeaderboard(env: Env, req: Request, s: Session | null): Promise<Response> {
  const u = new URL(req.url);
  const kind = u.searchParams.get('board');
  const date = u.searchParams.get('date') ?? '';
  if (kind === 'endurance') return json(await leaderboard(env, 'endurance', s?.playerId ?? null));
  if (kind === 'daily' && DATE_RE.test(date)) return json(await leaderboard(env, `daily:${date}`, s?.playerId ?? null));
  return fail(400, 'bad board');
}

// ---------- owner + GM (PRD G1) ----------

function isOwnerEmail(env: Env, email: string | null | undefined): boolean {
  const o = env.OWNER_EMAIL?.trim().toLowerCase();
  return !!o && !!email && email === o;
}
async function isOwner(env: Env, playerId: string): Promise<boolean> {
  const r = await env.DB.prepare(
    `SELECT i.subject FROM identities i JOIN players p ON p.id = i.player_id
     WHERE i.player_id = ? AND i.provider = 'email' AND p.licensed_at IS NOT NULL`
  ).bind(playerId).first<{ subject: string }>();
  return isOwnerEmail(env, r?.subject);
}
const gmOpen = (s: Session) => !!s.gmUntil && s.gmUntil > Date.now();

async function audit(env: Env, req: Request, playerId: string | null, action: string, detail = '') {
  await env.DB.prepare('INSERT INTO gm_audit (player_id, action, detail, ip, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(playerId, action, detail.slice(0, 200), req.headers.get('cf-connecting-ip') ?? 'local', Date.now()).run();
}

function rp(req: Request) {
  const u = new URL(req.url);
  return { rpID: u.hostname, origin: `${u.protocol}//${u.host}` };
}

async function saveChallenge(env: Env, s: Session, challenge: string) {
  await env.DB.prepare('UPDATE sessions SET challenge = ?, challenge_expires = ? WHERE token_hash = ?')
    .bind(challenge, Date.now() + CHALLENGE_TTL, s.tokenHash).run();
}
/** single use: cleared before verification so a response can't be replayed */
async function takeChallenge(env: Env, s: Session): Promise<string | null> {
  await env.DB.prepare('UPDATE sessions SET challenge = NULL, challenge_expires = NULL WHERE token_hash = ?')
    .bind(s.tokenHash).run();
  return s.challenge && (s.challengeExpires ?? 0) > Date.now() ? s.challenge : null;
}

async function postPasskeyOptions(env: Env, req: Request, s: Session): Promise<Response> {
  if (s.kind !== 'license' || !(await isOwner(env, s.playerId))) {
    await audit(env, req, s.playerId, 'denied', 'passkey options');
    return fail(403, 'Owner only.');
  }
  const email = (await env.DB.prepare("SELECT subject FROM identities WHERE player_id = ? AND provider = 'email'")
    .bind(s.playerId).first<{ subject: string }>())!.subject;
  const existing = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE player_id = ?')
    .bind(s.playerId).all<{ id: string; transports: string | null }>();
  const opts = await generateRegistrationOptions({
    rpName: 'Night Run: NYC',
    rpID: rp(req).rpID,
    userName: email,
    userDisplayName: 'Night Run owner',
    userID: new TextEncoder().encode(s.playerId),
    attestationType: 'none',
    excludeCredentials: (existing.results ?? []).map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
  await saveChallenge(env, s, opts.challenge);
  return json(opts);
}

async function postPasskeyVerify(env: Env, req: Request, s: Session): Promise<Response> {
  if (s.kind !== 'license' || !(await isOwner(env, s.playerId))) return fail(403, 'Owner only.');
  const expectedChallenge = await takeChallenge(env, s);
  if (!expectedChallenge) return fail(400, 'Passkey request expired. Try again.');
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: await req.json(), expectedChallenge, expectedOrigin: origin, expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch (e) {
    return fail(400, `Passkey not accepted: ${(e as Error).message}`.slice(0, 160));
  }
  if (!v.verified || !v.registrationInfo) return fail(400, 'Passkey not accepted.');
  const c = v.registrationInfo.credential;
  await env.DB.prepare(
    'INSERT INTO passkeys (id, player_id, public_key, counter, transports, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(c.id, s.playerId, isoBase64URL.fromBuffer(c.publicKey), c.counter,
    c.transports ? JSON.stringify(c.transports) : null, Date.now()).run();
  await audit(env, req, s.playerId, 'passkey_added', c.id.slice(0, 16));
  return json(await me(env, s));
}

async function postGmOptions(env: Env, req: Request, s: Session): Promise<Response> {
  if (!(await rateOk(env.DB, `gm:${req.headers.get('cf-connecting-ip') ?? 'local'}`, 20, 3600e3))) return fail(429, 'slow down');
  // signed in as the owner: offer their keys; otherwise any discoverable passkey
  // (owner on a fresh device) — non-owner keys fail at verify
  const keys = await env.DB.prepare('SELECT id, transports FROM passkeys WHERE player_id = ?')
    .bind(s.playerId).all<{ id: string; transports: string | null }>();
  const opts = await generateAuthenticationOptions({
    rpID: rp(req).rpID,
    userVerification: 'required',
    allowCredentials: (keys.results ?? []).map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  await saveChallenge(env, s, opts.challenge);
  return json(opts);
}

async function postGmVerify(env: Env, req: Request, s: Session): Promise<Response> {
  const expectedChallenge = await takeChallenge(env, s);
  if (!expectedChallenge) return fail(400, 'Passkey request expired. Try again.');
  const body = await req.json<{ id?: string }>().catch(() => ({}) as { id?: string });
  const key = await env.DB.prepare('SELECT id, player_id, public_key, counter, transports FROM passkeys WHERE id = ?')
    .bind(String(body.id ?? '')).first<{ id: string; player_id: string; public_key: string; counter: number; transports: string | null }>();
  if (!key) {
    await audit(env, req, s.playerId, 'denied', 'unknown passkey');
    return fail(403, 'Owner only.');
  }
  const { rpID, origin } = rp(req);
  let v;
  try {
    v = await verifyAuthenticationResponse({
      response: body as Parameters<typeof verifyAuthenticationResponse>[0]['response'],
      expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
      credential: {
        id: key.id, publicKey: isoBase64URL.toBuffer(key.public_key), counter: key.counter,
        transports: key.transports ? JSON.parse(key.transports) : undefined,
      },
    });
  } catch (e) {
    await audit(env, req, key.player_id, 'denied', (e as Error).message);
    return fail(403, 'Passkey not accepted.');
  }
  // still the owner? (changing OWNER_EMAIL revokes every key)
  if (!v.verified || !(await isOwner(env, key.player_id))) {
    await audit(env, req, key.player_id, 'denied', 'not owner');
    return fail(403, 'Owner only.');
  }
  const now = Date.now();
  await env.DB.prepare('UPDATE passkeys SET counter = ?, last_used = ? WHERE id = ?')
    .bind(v.authenticationInfo.newCounter, now, key.id).run();

  let sess = s;
  const headers: Record<string, string> = {};
  if (s.playerId !== key.player_id || s.kind !== 'license') {
    // passkey sign-in on this device: rotate into an owner license session
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(s.tokenHash).run();
    const token = randomToken();
    const exp = now + LICENSE_TTL;
    const hash = await sha256(token);
    await env.DB.prepare(
      'INSERT INTO sessions (token_hash, player_id, kind, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(hash, key.player_id, 'license', now, now, exp).run();
    headers['set-cookie'] = sessionCookie(req, token, LICENSE_TTL);
    sess = { tokenHash: hash, playerId: key.player_id, kind: 'license', expiresAt: exp };
  }
  sess.gmUntil = now + GM_TTL;
  await env.DB.prepare('UPDATE sessions SET gm_until = ? WHERE token_hash = ?').bind(sess.gmUntil, sess.tokenHash).run();
  await audit(env, req, key.player_id, 'gm_open');
  return json(await me(env, sess), 200, headers);
}

async function postGmExit(env: Env, req: Request, s: Session): Promise<Response> {
  if (gmOpen(s)) await audit(env, req, s.playerId, 'gm_close');
  await env.DB.prepare('UPDATE sessions SET gm_until = NULL WHERE token_hash = ?').bind(s.tokenHash).run();
  s.gmUntil = null;
  return json(await me(env, s));
}

// ---------- entry ----------

export async function handle(req: Request, env: Env): Promise<Response> {
  const path = new URL(req.url).pathname.replace(/\/+$/, '');
  const method = req.method;
  try {
    if (method === 'GET' && path === '/api/leaderboard') return getLeaderboard(env, req, await loadSession(env, req));
    if (method !== 'POST') return fail(405, 'method not allowed');
    if (!sameOrigin(req)) return fail(403, 'bad origin');

    if (path === '/api/session') return postSession(env, req);
    if (path === '/api/auth/start') return postAuthStart(env, req);
    const s = await loadSession(env, req);
    if (path === '/api/auth/verify') return postAuthVerify(env, req, s);
    if (path === '/api/auth/logout') return postLogout(env, req, s);
    if (!s) return fail(401, 'no session');
    if (path === '/api/earn') return postEarn(env, req, s);
    if (path === '/api/race') return postRace(env, req, s);
    if (path === '/api/owner/passkey/options') return postPasskeyOptions(env, req, s);
    if (path === '/api/owner/passkey/verify') return postPasskeyVerify(env, req, s);
    if (path === '/api/gm/options') return postGmOptions(env, req, s);
    if (path === '/api/gm/verify') return postGmVerify(env, req, s);
    if (path === '/api/gm/exit') return postGmExit(env, req, s);
    return fail(404, 'not found');
  } catch (e) {
    console.error('[api]', path, e);
    return fail(500, 'server error');
  }
}
