// The NYC Public Library DMV desk: email one-time-code sign-in that turns a
// guest save into a permanent license (server/app.ts /api/auth/*). Built as a
// DOM overlay over the game; it swallows keys and taps so typing "w" in the
// email field doesn't drive the car.

import { api, ApiError, type Me } from './api';
import { creditsToDollars, type CreditWallet } from './credits';
import type { OwnerGate } from './owner';

const AMBER = '#ffb84d';
const CYAN = '#58e6ff';
const RED = '#ff4455';

const css = (el: HTMLElement, s: string) => { el.style.cssText = s; return el; };

export class DmvDesk {
  private root: HTMLDivElement;
  private body: HTMLDivElement;
  private email = '';
  private name = '';
  /** set by main: the desk closed (resume whatever screen was up) */
  onClose?: () => void;

  constructor(private wallet: CreditWallet, private owner: OwnerGate) {
    this.root = document.createElement('div');
    css(this.root, `position:fixed;inset:0;z-index:40;display:none;align-items:center;justify-content:center;
      background:rgba(3,1,4,0.82);font-family:"Avenir Next","Segoe UI",Roboto,sans-serif;color:#fff;
      padding:20px;box-sizing:border-box;`);
    // keep the game's key/tap handlers out of the form
    for (const ev of ['keydown', 'keyup', 'pointerdown'] as const) {
      this.root.addEventListener(ev, (e) => {
        e.stopPropagation();
        if (ev === 'keydown' && (e as KeyboardEvent).key === 'Escape') this.close();
      });
    }
    this.root.dataset.nrbtn = '1';
    const card = document.createElement('div');
    css(card, `position:relative;width:min(440px,100%);padding:26px 26px 22px;background:rgba(8,5,12,0.96);
      border:1px solid rgba(255,184,77,0.45);box-shadow:0 0 40px rgba(255,120,40,0.18);`);
    const head = document.createElement('div');
    head.innerHTML = `<div style="font-size:11px;letter-spacing:6px;color:${CYAN};">NYC PUBLIC LIBRARY &middot; 5TH AVE &amp; 42ND</div>
      <div style="font-size:30px;font-weight:900;letter-spacing:6px;color:${AMBER};margin-top:6px;
        text-shadow:0 0 18px rgba(255,120,40,0.6);">DMV</div>`;
    const x = document.createElement('div');
    x.textContent = '✕';
    css(x, 'position:absolute;right:14px;top:10px;font-size:18px;opacity:0.6;cursor:pointer;padding:6px;');
    x.addEventListener('click', () => this.close());
    this.body = document.createElement('div');
    card.append(head, x, this.body);
    this.root.appendChild(card);
    document.body.appendChild(this.root);
  }

  get isOpen() { return this.root.style.display !== 'none'; }

  open() {
    this.root.style.display = 'flex';
    if (!this.wallet.online) this.renderOffline();
    else if (this.wallet.licensed) this.renderLicensed(this.wallet.me!, 0, null);
    else this.renderEmail();
  }

  close() {
    this.root.style.display = 'none';
    this.onClose?.();
  }

  // ---------- steps ----------

  private renderOffline() {
    this.body.innerHTML = `<p style="${P}">The DMV desk can&rsquo;t reach the server right now. Your Credits are
      held on this device. Try again in a moment.</p>`;
    this.body.append(this.button('RETRY', true, async () => {
      await this.wallet.connect();
      this.open();
    }));
  }

  private renderEmail(error = '') {
    const me = this.wallet.me!;
    this.body.innerHTML = `
      <p style="${P}">Register your license to keep your garage and Credits forever, on any device, and post
      your times to the NYC leaderboards.</p>
      <div style="${STAT}">TO CLAIM &nbsp;<b style="color:#fff">${me.balance.toLocaleString()} CR</b>
        &nbsp;(&asymp; ${creditsToDollars(me.balance)} off real Supra parts &amp; gear)</div>`;
    const email = this.input('email', 'you@example.com', this.email);
    email.autocomplete = 'email';
    const name = this.input('text', 'Name on your license (optional)', this.name);
    name.maxLength = 20;
    const err = this.error(error);
    const send = this.button('SEND MY CODE', true, async () => {
      this.email = email.value.trim();
      this.name = name.value.trim();
      send.textContent = 'SENDING…';
      try {
        const r = await api.authStart(this.email);
        this.renderCode('', r.devCode);
      } catch (e) {
        this.renderEmail(e instanceof ApiError ? e.message : 'Could not reach the DMV.');
      }
    });
    email.addEventListener('keydown', (e) => { if (e.key === 'Enter') send.click(); });
    this.body.append(this.label('EMAIL'), email, this.label('DISPLAY NAME'), name, err, send,
      this.note('We email you a 6-digit code. No password. Your email is only used to sign you in.'));
    setTimeout(() => email.focus(), 30);
  }

  private renderCode(error = '', devCode?: string) {
    this.body.innerHTML = `<p style="${P}">We sent a 6-digit code to <b>${escapeHtml(this.email)}</b>.
      It expires in 10 minutes.</p>${devCode
      ? `<div style="${STAT}color:${CYAN};">DEV MODE &middot; CODE ${devCode}</div>` : ''}`;
    const code = this.input('text', '000000', '');
    code.inputMode = 'numeric';
    code.autocomplete = 'one-time-code';
    code.maxLength = 6;
    code.style.letterSpacing = '12px';
    code.style.fontSize = '26px';
    code.style.textAlign = 'center';
    const err = this.error(error);
    const verify = this.button('ISSUE MY LICENSE', true, async () => {
      verify.textContent = 'CHECKING…';
      try {
        const r = await api.authVerify(this.email, code.value, this.name);
        this.wallet.apply(r);
        this.renderLicensed(r, r.claimed, r.returning);
      } catch (e) {
        this.renderCode(e instanceof ApiError ? e.message : 'Could not reach the DMV.', devCode);
      }
    });
    code.addEventListener('keydown', (e) => { if (e.key === 'Enter') verify.click(); });
    const back = this.button('USE A DIFFERENT EMAIL', false, () => this.renderEmail());
    this.body.append(code, err, verify, back);
    setTimeout(() => code.focus(), 30);
  }

  private renderLicensed(me: Me, claimed: number, returning: boolean | null) {
    const name = me.player.displayName ?? 'DRIVER';
    this.body.innerHTML = `
      <div style="margin-top:14px;padding:16px 18px;border:1px solid rgba(88,230,255,0.5);
        background:linear-gradient(135deg,rgba(88,230,255,0.08),rgba(255,184,77,0.06));">
        <div style="font-size:10px;letter-spacing:5px;color:${CYAN};">STATE OF NIGHT RUN &middot; DRIVER LICENSE</div>
        <div style="font-size:24px;font-weight:900;letter-spacing:3px;margin-top:6px;">${escapeHtml(name.toUpperCase())}</div>
        <div style="font-size:12px;letter-spacing:2px;opacity:0.7;margin-top:2px;">${escapeHtml(me.player.email ?? '')}</div>
        <div style="font-size:12px;letter-spacing:3px;margin-top:10px;color:${AMBER};">CLASS S &middot; PROJECT CAR &rsquo;88 SUPRA TURBO A</div>
      </div>
      <div style="${STAT}">${returning === null ? 'LICENSE ON FILE' : returning ? 'WELCOME BACK' : 'LICENSE ISSUED'}${claimed
        ? ` &middot; +${claimed.toLocaleString()} CR CLAIMED FROM THIS DEVICE` : ''}</div>
      <div style="${STAT}">BALANCE <b style="color:#fff">${me.balance.toLocaleString()} CR</b>
        &nbsp;(&asymp; ${creditsToDollars(me.balance)} off)</div>
      <p style="${P}">Your Credits are saved to your license. Redeeming them in the store opens soon.</p>`;
    const drive = this.button('BACK TO THE STREET', true, () => this.close());
    const out = this.button('SIGN OUT', false, async () => {
      try { await api.logout(); } catch { /* cookie may already be gone */ }
      await this.wallet.connect(); // fresh guest session
      this.close();
    });
    this.body.append(drive, out);
    if (me.player.owner) this.renderOwner(me);
  }

  /** owner only: passkeys that unlock GM (PRD G1) */
  private renderOwner(me: Me, note = '') {
    const box = document.createElement('div');
    css(box, `margin-top:20px;padding:12px 14px;border:1px solid rgba(255,184,77,0.45);`);
    const n = me.player.passkeys;
    box.innerHTML = `<div style="font-size:10px;letter-spacing:5px;color:${AMBER};">OWNER &middot; GM ACCESS</div>
      <p style="${P}">${n
        ? `${n} passkey${n === 1 ? '' : 's'} on file. Press <b>G</b> while driving and confirm with Face ID, Touch ID or your device PIN. On a new device: <b>SHIFT+G</b>.`
        : 'Add a passkey to unlock GM mode. Until then GM stays locked on every device.'}</p>`;
    if (note) box.appendChild(this.error(note));
    const add = this.button(n ? 'ADD A PASSKEY ON THIS DEVICE' : 'ADD A PASSKEY', !n, async () => {
      const err = await this.owner.addPasskey();
      box.remove();
      this.renderOwner(this.wallet.me ?? me, err ?? '');
    });
    box.appendChild(add);
    this.body.appendChild(box);
  }

  // ---------- bits ----------

  private input(type: string, placeholder: string, value: string) {
    const i = document.createElement('input');
    i.type = type;
    i.placeholder = placeholder;
    i.value = value;
    css(i, `display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:12px 14px;font-size:16px;
      color:#fff;background:rgba(255,255,255,0.06);border:1px solid rgba(255,255,255,0.25);outline:none;
      font-family:inherit;border-radius:0;`);
    i.addEventListener('focus', () => { i.style.borderColor = AMBER; });
    i.addEventListener('blur', () => { i.style.borderColor = 'rgba(255,255,255,0.25)'; });
    return i;
  }
  private label(text: string) {
    const d = document.createElement('div');
    d.textContent = text;
    css(d, `font-size:10px;letter-spacing:4px;color:${CYAN};margin-top:16px;`);
    return d;
  }
  private error(text: string) {
    const d = document.createElement('div');
    d.textContent = text;
    css(d, `font-size:13px;color:${RED};margin-top:10px;min-height:${text ? 18 : 0}px;`);
    return d;
  }
  private note(text: string) {
    const d = document.createElement('div');
    d.textContent = text;
    css(d, 'font-size:11px;opacity:0.55;margin-top:12px;line-height:1.5;');
    return d;
  }
  private button(label: string, primary: boolean, on: () => void) {
    const b = document.createElement('div');
    b.textContent = label;
    b.dataset.nrbtn = '1';
    css(b, `margin-top:${primary ? 18 : 10}px;padding:13px 18px;text-align:center;cursor:pointer;
      font-size:14px;font-weight:800;letter-spacing:5px;${primary
        ? `color:#0a0508;background:${AMBER};` : `color:${CYAN};border:1px solid rgba(88,230,255,0.5);`}`);
    b.addEventListener('click', on);
    return b;
  }
}

const P = 'font-size:14px;line-height:1.6;opacity:0.85;margin:14px 0 0;';
const STAT = `font-size:13px;letter-spacing:2px;color:${AMBER};margin-top:12px;`;

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
