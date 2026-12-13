// Owner gate (PRD G1): GM mode opens only after the server verifies a fresh
// passkey assertion (Face ID / Touch ID / device PIN) from the owner's
// license. The client flag is convenience; the server is what refuses GM
// sessions Credits and leaderboard times.
//
// Browsers only allow a passkey prompt right after a key press or tap. If the
// options round trip takes that window away, the options are kept and the
// next press prompts immediately ("press G again").

import { startAuthentication, startRegistration, browserSupportsWebAuthn } from '@simplewebauthn/browser';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api, ApiError } from './api';
import type { CreditWallet } from './credits';

export type GateResult = 'open' | 'again' | 'denied' | 'cancelled' | 'unsupported';

export class OwnerGate {
  private ready: PublicKeyCredentialRequestOptionsJSON | null = null;

  constructor(private wallet: CreditWallet) {}

  get gmOpen(): boolean {
    const u = this.wallet.me?.gmUntil;
    return !!u && u > Date.now();
  }
  get isOwner(): boolean { return !!this.wallet.me?.player.owner; }

  /** run the passkey check; 'open' = GM granted by the server */
  async unlock(): Promise<GateResult> {
    if (this.gmOpen) return 'open';
    if (!browserSupportsWebAuthn()) return 'unsupported';
    let opts = this.ready;
    this.ready = null;
    try {
      if (!opts) opts = await api.gmOptions();
      const resp = await startAuthentication({ optionsJSON: opts });
      this.wallet.apply(await api.gmVerify(resp));
      return this.gmOpen ? 'open' : 'denied';
    } catch (e) {
      if (e instanceof ApiError) return 'denied';
      const name = (e as { name?: string }).name;
      // the prompt lost its key-press window: keep fresh options for the next press
      if (name === 'NotAllowedError' || name === 'SecurityError') {
        try { this.ready = await api.gmOptions(); } catch { /* offline */ }
        return this.ready ? 'again' : 'cancelled';
      }
      return 'cancelled';
    }
  }

  /** close GM on the server (Credits and board times resume next run) */
  async exit() {
    try { this.wallet.apply(await api.gmExit()); } catch { /* expires on its own */ }
  }

  /** owner: register this device's passkey (from the DMV desk) */
  async addPasskey(): Promise<string | null> {
    if (!browserSupportsWebAuthn()) return 'This browser has no passkey support.';
    try {
      const opts = await api.passkeyOptions();
      const resp = await startRegistration({ optionsJSON: opts });
      this.wallet.apply(await api.passkeyVerify(resp));
      return null;
    } catch (e) {
      if (e instanceof ApiError) return e.message;
      const name = (e as { name?: string }).name;
      if (name === 'InvalidStateError') return 'This device already has a passkey for Night Run.';
      if (name === 'NotAllowedError') return 'Cancelled. Tap ADD A PASSKEY to try again.';
      return 'Passkey setup failed.';
    }
  }
}
