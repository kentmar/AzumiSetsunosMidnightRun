// Tactical high-contrast DOM HUD: big MPH, fuel, integrity, credits, checkpoints,
// boundary warning, plus the attract / game-over / daily-results overlays.

import { MAX_RPM, REDLINE_RPM } from './vehicle';
import {
  DAILY_BONUS, STREAK_MILESTONES, formatTime, type DailyResult, type LeaderboardEntry,
} from './daily';
import { PARTS, PART_BY_ID, STAGES, TOTAL_PARTS, nextRegularPart, setsUntilPart } from '../shared/parts';
import { creditsToDollars } from './credits';

/** everything the Daily Route results screen shows */
export interface ResultsView extends DailyResult {
  date: string;
  top: LeaderboardEntry[];
  bestSprint: number | null;
}

const AMBER = '#ffb84d';
const CYAN = '#58e6ff';
const RED = '#ff4455';

function el(parent: HTMLElement, style: string, html = ''): HTMLDivElement {
  const d = document.createElement('div');
  d.style.cssText = style;
  d.innerHTML = html;
  parent.appendChild(d);
  return d;
}

const DIM = 'rgba(255,255,255,0.20)';

// Instrument numerals drawn as stroked polylines on a 5x10 grid rather than set
// in a font: square caps, open counters, one uniform weight. Matches the way the
// car and the contour map are drawn, and costs no font bytes.
const GLYPH: Record<string, number[][][]> = {
  '0': [[[0, 0], [5, 0], [5, 10], [0, 10], [0, 0]]],
  '1': [[[1.4, 1.6], [3.4, 0], [3.4, 10]]],
  '2': [[[0, 1.8], [0, 0], [5, 0], [5, 5], [0, 5], [0, 10], [5, 10]]],
  '3': [[[0, 0], [5, 0], [5, 10], [0, 10]], [[1, 5], [5, 5]]],
  '4': [[[0, 0], [0, 6], [5, 6]], [[5, 1.2], [5, 10]]],
  '5': [[[5, 0], [0, 0], [0, 5], [5, 5], [5, 10], [0, 10]]],
  '6': [[[5, 0], [0, 0], [0, 10], [5, 10], [5, 5], [0, 5]]],
  '7': [[[0, 0], [5, 0], [5, 10]]],
  '8': [[[0, 0], [5, 0], [5, 10], [0, 10], [0, 0]], [[0, 5], [5, 5]]],
  '9': [[[5, 5], [0, 5], [0, 0], [5, 0], [5, 10], [0, 10]]],
  '.': [[[2.3, 9.6], [2.7, 9.6]]],
  '-': [[[1, 5], [4, 5]]],
  ':': [[[2.3, 2.6], [2.7, 2.6]], [[2.3, 7.4], [2.7, 7.4]]],
};

function numerals(text: string | number, size: number, color: string, weight = 1.1, gap = 2.2): string {
  const unit = size / 10;
  let x = 0, paths = '';
  for (const ch of String(text)) {
    const g = GLYPH[ch];
    const w = ch === '.' || ch === ':' ? 2.4 : ch === '1' ? 4.2 : 5;
    if (g) {
      for (const line of g) {
        const d = line
          .map(([px, py], i) => `${i ? 'L' : 'M'}${((x + px) * unit).toFixed(2)},${(py * unit).toFixed(2)}`)
          .join(' ');
        paths += `<path d="${d}" fill="none" stroke="${color}" stroke-width="${(weight * unit).toFixed(2)}"
          stroke-linecap="square" stroke-linejoin="miter"/>`;
      }
    }
    x += w + gap;
  }
  const tw = Math.max(1, (x - gap) * unit);
  return `<svg width="${tw.toFixed(1)}" height="${size}" viewBox="0 0 ${tw.toFixed(1)} ${size}"
    style="display:block;overflow:visible">${paths}</svg>`;
}

/** corner-bracket frame, the motif that ties the whole cluster together */
function brackets(host: HTMLElement, color: string, size = 6) {
  // only promote static elements — absolutely-positioned hosts must keep theirs
  if (!host.style.position) host.style.position = 'relative';
  const mk = (css: string) => {
    const d = document.createElement('div');
    d.style.cssText = `position:absolute;width:${size}px;height:${size}px;${css}`;
    host.appendChild(d);
  };
  mk(`left:0;top:0;border-left:1px solid ${color};border-top:1px solid ${color};`);
  mk(`right:0;top:0;border-right:1px solid ${color};border-top:1px solid ${color};`);
  mk(`left:0;bottom:0;border-left:1px solid ${color};border-bottom:1px solid ${color};`);
  mk(`right:0;bottom:0;border-right:1px solid ${color};border-bottom:1px solid ${color};`);
}

export class Hud {
  root: HTMLDivElement;
  private mph: HTMLDivElement;
  private gear: HTMLDivElement;
  private fuelLabel: HTMLDivElement;
  private credits: HTMLDivElement;
  private checkpoints: HTMLDivElement;
  private warning: HTMLDivElement;
  private popupEl: HTMLDivElement;
  private flashEl: HTMLDivElement;
  private attractEl: HTMLDivElement;
  private gameOverEl: HTMLDivElement;
  private goReason: HTMLDivElement;
  private goPrompt: HTMLDivElement;
  private goSub!: HTMLDivElement;
  private goNote!: HTMLDivElement;
  private goKicker!: HTMLDivElement;
  private goHeadline!: HTMLDivElement;
  private goDmvBtn!: HTMLDivElement;
  private licenseEl!: HTMLDivElement;
  private license: { licensed: boolean; name: string | null; expiresAt: number | null } =
    { licensed: false, name: null, expiresAt: null };
  /** set by main: open the DMV desk */
  onDmv?: () => void;
  private driveBtn!: HTMLDivElement;
  /** set by Game: DMV screen's Drive again */
  onDriveAgain?: () => void;
  private fpsEl: HTMLDivElement;
  private odo!: HTMLDivElement;
  private cluster!: HTMLDivElement;
  private fuelGauge!: SVGLineElement[];
  private revGauge!: SVGLineElement[];
  private fuelReadout!: HTMLDivElement;
  private revReadout!: HTMLDivElement;
  private healthSegs!: HTMLDivElement[];
  private tripLine!: HTMLDivElement;
  private tripMiles = '0.0';
  private compassRing!: SVGGElement;
  private compassLabel!: SVGTextElement;
  private runSeconds = 0;
  private popupT = 0;

  constructor() {
    this.root = document.createElement('div');
    this.root.style.cssText = `position:fixed;inset:0;pointer-events:none;color:${AMBER};
      font-family:"Avenir Next","Segoe UI",Roboto,sans-serif;z-index:10;
      font-variant-numeric:tabular-nums;text-transform:uppercase;`;
    document.body.appendChild(this.root);

    el(this.root, `position:absolute;inset:0;background:radial-gradient(ellipse at center,
      transparent 55%, rgba(0,0,0,0.5) 100%);`);

    // ============ instrument cluster ============
    // Gauges thrown wide to the screen edges; speed and gear ride the right,
    // clear of the road and of the minimap below them.
    const fuelCol = el(this.root, `position:absolute;left:26px;bottom:18px;
      display:flex;flex-direction:column;align-items:center;gap:5px;`);
    el(fuelCol, `font-size:9px;letter-spacing:3px;opacity:0.55;`, '100%');
    this.fuelGauge = this.buildArcGauge(fuelCol, -1);
    this.fuelReadout = el(fuelCol, `padding:3px 9px;`, '');
    brackets(this.fuelReadout, 'rgba(255,184,77,0.55)');
    this.fuelLabel = el(fuelCol, `font-size:9px;letter-spacing:3px;opacity:0.7;`, 'FUEL %');

    const speedCluster = el(this.root, `position:absolute;right:272px;bottom:18px;
      display:flex;align-items:flex-end;gap:16px;`);
    this.cluster = speedCluster;

    const mid = el(speedCluster, `display:flex;flex-direction:column;align-items:flex-end;`);
    this.mph = el(mid, `height:58px;display:flex;align-items:center;`, '');
    el(mid, `font-size:11px;letter-spacing:7px;opacity:0.8;margin-top:6px;color:#fff;`, 'MPH');
    this.gear = el(mid, `font-size:15px;letter-spacing:2px;color:${AMBER};margin-top:9px;
      padding:2px 11px;`, 'G1');
    brackets(this.gear, 'rgba(255,184,77,0.5)', 5);

    const revCol = el(speedCluster, `display:flex;flex-direction:column;align-items:center;gap:5px;`);
    el(revCol, `font-size:9px;letter-spacing:3px;color:${RED};opacity:0.7;`, 'REDLINE');
    this.revGauge = this.buildArcGauge(revCol, 1);
    this.revReadout = el(revCol, `padding:3px 9px;`, '');
    brackets(this.revReadout, 'rgba(88,230,255,0.55)');
    el(revCol, `font-size:9px;letter-spacing:3px;opacity:0.7;`, 'RPM');

    // ---- compass, top-left under integrity ----
    this.buildCompass();

    // ---- integrity, top-left ----
    const hBox = el(this.root, `position:absolute;left:34px;top:26px;`);
    el(hBox, `font-size:10px;letter-spacing:5px;margin-bottom:6px;opacity:0.85;`, 'INTEGRITY');
    const hFrame = el(hBox, `padding:5px 7px;`);
    brackets(hFrame, 'rgba(255,255,255,0.35)');
    this.healthSegs = [];
    const hRow = el(hFrame, `display:flex;gap:3px;`);
    for (let i = 0; i < 20; i++) {
      this.healthSegs.push(el(hRow, `width:8px;height:12px;background:${CYAN};`));
    }

    // ---- credits + mileage + checkpoints, top-right ----
    const tr = el(this.root, `position:absolute;right:34px;top:26px;
      display:flex;flex-direction:column;align-items:flex-end;gap:7px;`);
    const trTop = el(tr, `display:flex;align-items:center;gap:10px;`);
    this.credits = el(trTop, `font-size:15px;letter-spacing:3px;padding:4px 12px;`, '0 CR');
    brackets(this.credits, 'rgba(255,184,77,0.45)', 5);
    this.odo = el(trTop, `font-size:15px;letter-spacing:2px;padding:4px 12px;color:#fff;`, '0.0 MI');
    brackets(this.odo, 'rgba(255,255,255,0.35)', 5);
    this.checkpoints = el(tr, `font-size:15px;letter-spacing:3px;color:${CYAN};padding:4px 12px;`, '');
    brackets(this.checkpoints, 'rgba(88,230,255,0.45)', 5);
    this.tripLine = el(tr, `font-size:10px;letter-spacing:2px;opacity:0.6;color:#fff;`,
      'TRIP 0.0 MI &middot; 0:00');
    // Daily Route clock (stays visible on touch, unlike the trip line)
    this.dailyTimer = el(tr, `font-size:15px;letter-spacing:3px;color:${AMBER};padding:4px 12px;display:none;`);
    brackets(this.dailyTimer, 'rgba(255,184,77,0.45)', 5);

    // boundary warning, top-center
    this.warning = el(this.root, `position:absolute;left:50%;transform:translateX(-50%);top:56px;
      font-size:22px;font-weight:700;letter-spacing:6px;color:${RED};text-align:center;
      text-shadow:0 0 16px rgba(255,40,60,0.9);display:none;
      border:1px solid ${RED};padding:8px 22px;background:rgba(60,0,8,0.45);`);

    // center popup
    this.popupEl = el(this.root, `position:absolute;left:50%;top:34%;transform:translate(-50%,-50%);
      font-size:34px;font-weight:800;letter-spacing:8px;color:${CYAN};opacity:0;
      text-shadow:0 0 20px rgba(80,220,255,0.9);transition:opacity 0.2s;`);

    // impact flash
    this.flashEl = el(this.root, `position:absolute;inset:0;background:#fff;opacity:0;`);

    // pause overlay
    this.pauseEl = el(this.root, `position:absolute;inset:0;display:none;flex-direction:column;
      align-items:center;justify-content:center;background:rgba(4,2,8,0.55);`);
    el(this.pauseEl, `font-size:52px;font-weight:900;letter-spacing:14px;
      text-shadow:0 0 24px rgba(255,150,40,0.8);`, 'PAUSED');
    el(this.pauseEl, `font-size:14px;letter-spacing:4px;margin-top:18px;color:${CYAN};`,
      'ESC TO RESUME');

    this.fpsEl = el(this.root, `position:absolute;right:8px;bottom:6px;font-size:10px;opacity:0.5;letter-spacing:2px;`);

    // ---- attract screen: a showcase over the live cinematic reel ----
    // everything built so far except vignette/flash/pause/fps is gameplay HUD,
    // hidden while the reel plays so the city gets the whole frame
    this.playEls = Array.from(this.root.children).slice(1)
      .filter((c) => c !== this.flashEl && c !== this.pauseEl && c !== this.fpsEl && c !== this.popupEl) as HTMLElement[];
    this.partEl = el(this.root, `position:absolute;left:50%;top:calc(6% + 70px);transform:translate(-50%,0);opacity:0;width:max-content;
      padding:14px 28px;text-align:center;background:rgba(6,4,10,0.7);pointer-events:none;max-width:86vw;`, '');
    brackets(this.partEl, 'rgba(88,230,255,0.6)', 8);
    this.attractEl = el(this.root, `position:absolute;inset:0;display:flex;flex-direction:column;
      justify-content:flex-end;padding:0 0 calc(30px + env(safe-area-inset-bottom)) 0;`);
    // letterbox bars + bottom gradient for legibility
    el(this.attractEl, `position:absolute;left:0;right:0;top:0;height:7vh;background:#000;`);
    el(this.attractEl, `position:absolute;left:0;right:0;bottom:0;height:62%;
      background:linear-gradient(to top,rgba(3,1,4,0.92) 0%,rgba(3,1,4,0.55) 45%,transparent 100%);`);
    this.shotEl = el(this.attractEl, `position:absolute;left:max(28px,4vw);top:calc(7vh + 18px);
      font-size:11px;letter-spacing:5px;color:${CYAN};opacity:0.9;display:flex;align-items:center;gap:10px;`);
    this.shotEl.classList.add("nr-wide");
    this.cutEl = el(this.attractEl, `position:absolute;inset:0;background:#000;opacity:0;pointer-events:none;`);

    const row = el(this.attractEl, `position:relative;display:flex;align-items:flex-end;justify-content:space-between;
      gap:24px;flex-wrap:wrap;padding:0 max(28px,4vw);`);
    const left = el(row, `display:flex;flex-direction:column;align-items:flex-start;max-width:640px;`);
    el(left, `font-size:12px;letter-spacing:10px;color:${CYAN};margin-bottom:8px;`, 'AZUMI SETSUNO PRESENTS');
    el(left, `font-size:clamp(44px,8vw,88px);font-weight:900;letter-spacing:8px;line-height:0.95;color:${AMBER};
      text-shadow:0 0 30px rgba(255,90,40,0.85),0 0 70px rgba(255,40,40,0.45);`, 'NIGHT RUN');
    el(left, `font-size:clamp(18px,2.6vw,28px);font-weight:700;letter-spacing:22px;color:${RED};
      text-shadow:0 0 18px rgba(255,60,60,0.8);margin-top:6px;`, 'N Y C');
    this.taglineEl = el(left, `font-size:14px;letter-spacing:3px;color:#fff;opacity:0.85;margin-top:18px;
      line-height:1.6;min-height:22px;transition:opacity 0.5s;text-transform:none;`, '');
    this.taglineEl.classList.add('nr-wide');
    const cta = el(left, `margin-top:22px;padding:12px 26px;font-size:20px;font-weight:800;letter-spacing:7px;
      color:#0a0508;background:${AMBER};box-shadow:0 0 28px rgba(255,150,40,0.55);`, 'PRESS ENTER TO DRIVE');
    cta.animate([{ boxShadow: '0 0 14px rgba(255,150,40,0.35)' }, { boxShadow: '0 0 34px rgba(255,150,40,0.85)' },
      { boxShadow: '0 0 14px rgba(255,150,40,0.35)' }], { duration: 1800, iterations: Infinity });
    this.coinEl = cta;
    this.attractCreditLine = el(left, `font-size:13px;font-weight:700;letter-spacing:4px;margin-top:12px;color:${CYAN};opacity:0.95;`, '');
    // restoration garage: one cell per part
    this.garageEl = el(left, `margin-top:14px;font-size:11px;letter-spacing:4px;color:#fff;`, '');
    this.licenseEl = el(left, `font-size:11px;letter-spacing:4px;margin-top:10px;color:${AMBER};cursor:pointer;
      pointer-events:auto;padding:6px 0;`, '');
    this.licenseEl.dataset.nrbtn = '1';
    this.licenseEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.onDmv?.();
    });

    const right = el(row, `display:flex;flex-direction:column;align-items:flex-end;gap:14px;`);
    // endurance panel: the Midtown Night Loop. Tappable like the daily panel
    this.enduranceEl = el(right, `padding:10px 20px;text-align:right;
      pointer-events:auto;cursor:pointer;background:rgba(6,4,10,0.55);line-height:1.9;
      max-width:calc(100vw - 56px);box-sizing:border-box;`);
    this.enduranceEl.dataset.nrbtn = '1';
    this.enduranceEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.onEnduranceTap?.();
    });
    this.enduranceBody = el(this.enduranceEl, `pointer-events:none;`);
    brackets(this.enduranceEl, 'rgba(255,184,77,0.6)', 7);
    // daily panel: today's route status, streak, tonight's weather. Tappable
    // (data-nrbtn keeps the touch "tap anywhere" coin/start from firing too)
    this.dailyEl = el(right, `padding:10px 20px;text-align:right;
      pointer-events:auto;cursor:pointer;background:rgba(6,4,10,0.55);line-height:1.9;
      max-width:calc(100vw - 56px);box-sizing:border-box;`);
    this.dailyEl.dataset.nrbtn = '1';
    this.dailyEl.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.onDailyTap?.();
    });
    this.dailyBody = el(this.dailyEl, `pointer-events:none;`);
    brackets(this.dailyEl, 'rgba(88,230,255,0.55)', 7);
    this.hintEl = el(right, `font-size:10px;letter-spacing:3px;opacity:0.6;line-height:2;text-align:right;`,
      'W/&#8593; THROTTLE &nbsp; S/&#8595; BRAKE &nbsp; A D STEER<br/>SPACE HANDBRAKE &nbsp; R FLIP RESCUE &nbsp; ESC PAUSE');
    this.dataStampEl = el(this.attractEl, `position:absolute;right:max(28px,4vw);top:calc(7vh + 18px);
      font-size:9px;letter-spacing:2px;opacity:0.45;text-align:right;line-height:1.8;max-width:42vw;`);

    this.dataStampEl.className = 'nr-wide';
    this.hintEl.className = 'nr-wide';
    const taglines = [
      'Real midtown Manhattan, rebuilt from OpenStreetMap — every avenue, every tower.',
      'Restore an \u201988 Supra Turbo A, one earned part at a time.',
      'Tear through storms on the West Side Highway, the FDR and the Lincoln Tunnel.',
      'Crash hard: panels tear off, the frame crumples, the run is on the line.',
      'One Daily Route, the same for every driver. Keep the streak alive.',
    ];
    let ti = 0;
    const nextTag = () => {
      this.taglineEl.style.opacity = '0';
      setTimeout(() => { this.taglineEl.textContent = taglines[ti++ % taglines.length]; this.taglineEl.style.opacity = '0.85'; }, 500);
    };
    nextTag();
    setInterval(nextTag, 5000);

    // ---- totaled: DMV sign-up screen (shown after the explosion cutscene) ----
    this.gameOverEl = el(this.root, `position:absolute;inset:0;display:none;flex-direction:column;
      align-items:center;justify-content:center;text-align:center;padding:24px;box-sizing:border-box;
      background:radial-gradient(ellipse at center,rgba(30,2,6,0.82) 0%,rgba(4,1,3,0.94) 75%);`);
    this.goReason = el(this.gameOverEl, `font-size:clamp(40px,8vw,72px);font-weight:900;letter-spacing:10px;color:${RED};
      text-shadow:0 0 30px rgba(255,40,60,0.9);line-height:1;`, 'TOTALED');
    this.goSub = el(this.gameOverEl, `font-size:12px;letter-spacing:6px;margin-top:12px;color:#fff;opacity:0.7;`, '');
    const card = el(this.gameOverEl, `margin-top:30px;padding:22px 28px;max-width:520px;
      background:rgba(6,4,10,0.6);text-transform:none;`);
    brackets(card, 'rgba(255,184,77,0.6)', 9);
    this.goKicker = el(card, `font-size:11px;letter-spacing:6px;color:${CYAN};text-transform:uppercase;`,
      'NYC PUBLIC LIBRARY &middot; DMV');
    this.goHeadline = el(card, `font-size:22px;font-weight:800;letter-spacing:2px;margin-top:10px;color:#fff;line-height:1.35;`,
      'Your Credits are at risk.<br/>Register at the DMV to keep them forever.');
    this.goPrompt = el(card, `font-size:14px;letter-spacing:2px;margin-top:16px;color:${AMBER};line-height:1.9;`);
    this.goNote = el(card, `font-size:11px;letter-spacing:1px;margin-top:10px;color:#fff;opacity:0.55;line-height:1.6;`, '');
    const btns = el(this.gameOverEl, `display:flex;gap:14px;margin-top:26px;flex-wrap:wrap;justify-content:center;
      pointer-events:auto;`);
    const mkBtn = (label: string, primary: boolean) => {
      const b = el(btns, `padding:13px 26px;font-size:16px;font-weight:800;letter-spacing:5px;cursor:pointer;
        ${primary ? `color:#0a0508;background:${AMBER};box-shadow:0 0 26px rgba(255,150,40,0.55);`
          : `color:${CYAN};border:1px solid rgba(88,230,255,0.6);`}transition:opacity 0.25s;`, label);
      b.dataset.nrbtn = '1';
      return b;
    };
    const dmv = mkBtn('GO TO THE DMV', true);
    this.goDmvBtn = dmv;
    this.driveBtn = mkBtn('DRIVE AGAIN', false);
    dmv.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.onDmv?.();
    });
    this.driveBtn.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      this.onDriveAgain?.();
    });

    // ---- daily results ----
    this.resultsEl = el(this.root, `position:absolute;inset:0;display:none;flex-direction:column;
      align-items:center;justify-content:center;background:rgba(2,4,10,0.72);text-align:center;`);
    this.resultsBody = el(this.resultsEl, ``);
    this.resultsPrompt = el(this.resultsEl, `font-size:16px;letter-spacing:4px;margin-top:26px;color:${CYAN};`);
  }

  private dailyTimer!: HTMLDivElement;
  private dailyEl!: HTMLDivElement;
  private dailyBody!: HTMLDivElement;
  private resultsEl!: HTMLDivElement;
  private resultsBody!: HTMLDivElement;
  private resultsPrompt!: HTMLDivElement;
  private skyLabel = '';
  private dailyArgs: [string, number, number | null] = ['', 0, null];
  /** set by main: the daily panel was clicked/tapped */
  onDailyTap?: () => void;

  private enduranceEl!: HTMLDivElement;
  private enduranceBody!: HTMLDivElement;
  /** set by Game: the endurance panel was clicked/tapped */
  onEnduranceTap?: () => void;

  /** attract-screen endurance panel */
  private enduranceArgs: [number | null, boolean] = [null, false];
  setEndurance(best: number | null, paidToday: boolean) {
    this.enduranceArgs = [best, paidToday];
    const go = this.touchMode ? 'TAP HERE TO RACE' : 'PRESS E TO RACE';
    this.enduranceBody.innerHTML = `
      <div style="font-size:11px;letter-spacing:5px;color:${AMBER};">ENDURANCE &middot; MIDTOWN NIGHT LOOP</div>
      <div style="font-size:13px;letter-spacing:3px;color:#fff;">3 LAPS &middot; ~25 KM &middot; FINAL LAP VIA LINCOLN TUNNEL</div>
      <div style="font-size:13px;letter-spacing:3px;">BEST <span style="color:#fff;">${best !== null ? formatTime(best) : '&mdash;'}</span>
        &middot; ${paidToday ? '<span style="opacity:0.6">FINISH BONUS PAID TODAY</span>' : 'FINISH +25 CR'}</div>
      <div style="font-size:12px;letter-spacing:4px;color:${CYAN};opacity:0.9;">${go}</div>`;
  }

  /** race HUD: lap + gate counter */
  setLap(lap: number, laps: number, cp: number, cps: number) {
    this.checkpoints.textContent = `LAP ${Math.min(lap, laps)}/${laps} · GATE ${cp}/${cps}`;
  }

  /** NYC leaderboard under a results screen (server), or a license nudge */
  private lastGlobal: [string, { name: string; time: number; you: boolean }[] | null, string] | null = null;
  setGlobalBoard(title: string, rows: { name: string; time: number; you: boolean }[] | null, nudge = '') {
    this.lastGlobal = [title, rows, nudge];
    this.resultsBody.querySelector('[data-global]')?.remove();
    const box = document.createElement('div');
    box.dataset.global = '1';
    box.style.cssText = `position:relative;margin:14px auto 0;padding:12px 20px;width:max-content;min-width:260px;
      font-size:14px;letter-spacing:3px;line-height:1.9;background:rgba(6,4,10,0.45);`;
    box.innerHTML = `<div style="font-size:11px;letter-spacing:5px;color:${AMBER};margin-bottom:4px;">${title}</div>` + (rows
      ? rows.slice(0, 5).map((r, i) => `<div style="display:flex;justify-content:space-between;gap:40px;
          color:${r.you ? AMBER : '#fff'};opacity:${r.you ? 1 : 0.8};"><span>${i + 1}. ${escapeHtml(r.name.toUpperCase())}</span>
          <span>${formatTime(r.time)}</span></div>`).join('') || '<div style="opacity:0.5">&mdash;</div>'
      : `<div style="font-size:12px;opacity:0.75;text-transform:none;letter-spacing:1px;">${nudge}</div>`);
    this.resultsBody.appendChild(box);
    brackets(box, 'rgba(255,184,77,0.45)', 6);
  }

  /** endurance finish screen */
  showEnduranceResults(r: {
    total: number; laps: number[]; best: number | null; newBest: boolean;
    lapCredits: number; finishPay: number; runEarned: number;
  }) {
    this.resultsEl.style.display = 'flex';
    this.popupT = 0;
    this.popupEl.style.opacity = '0';
    const rows = r.laps.map((t, i) => `<div style="display:flex;justify-content:space-between;gap:40px;color:#fff;">
      <span>LAP ${i + 1}${i === r.laps.length - 1 ? ' &middot; TUNNEL' : ''}</span><span>${formatTime(t)}</span></div>`).join('');
    this.resultsBody.innerHTML = `
      <div style="font-size:14px;letter-spacing:10px;color:${AMBER};">ENDURANCE &middot; MIDTOWN NIGHT LOOP</div>
      <div style="font-size:44px;font-weight:900;letter-spacing:8px;margin-top:8px;
        text-shadow:0 0 26px rgba(255,150,40,0.8);">FINISHED</div>
      <div style="display:flex;justify-content:center;margin-top:16px;">${numerals(formatTime(r.total), 46, '#fff', 1.05, 2.1)}</div>
      <div style="margin-top:8px;font-size:13px;letter-spacing:3px;">${r.newBest
        ? `<span style="color:${CYAN};font-size:14px;letter-spacing:4px;">NEW BEST</span>`
        : `BEST ${r.best !== null ? formatTime(r.best) : '&mdash;'}`}</div>
      <div style="margin-top:14px;font-size:15px;letter-spacing:3px;color:${AMBER};line-height:1.8;">
        LAPS +${r.lapCredits} CR${r.finishPay ? `<br/>FINISH +${r.finishPay} CR` : '<br/><span style="opacity:0.6">FINISH BONUS ALREADY PAID TODAY</span>'}
        <br/><span style="color:#fff;">THIS RACE +${r.runEarned} CR</span></div>
      <div style="position:relative;margin:22px auto 0;padding:12px 20px;width:max-content;min-width:260px;
        font-size:14px;letter-spacing:3px;line-height:1.9;background:rgba(6,4,10,0.45);" data-lb>
        <div style="font-size:11px;letter-spacing:5px;color:${CYAN};margin-bottom:4px;">LAP TIMES</div>
        ${rows}
      </div>`;
    const lb = this.resultsBody.querySelector('[data-lb]') as HTMLDivElement | null;
    if (lb) brackets(lb, 'rgba(88,230,255,0.45)', 6);
  }

  /** tonight's weather name for the daily panel */
  setSkyLabel(label: string) {
    this.skyLabel = label;
    this.setDaily(...this.dailyArgs);
  }

  /** attract-screen daily panel */
  setDaily(date: string, streak: number, best: number | null) {
    this.dailyArgs = [date, streak, best];
    const next = STREAK_MILESTONES.find((m) => m > streak);
    const status = best === null
      ? `<span style="color:${RED}">NOT RUN</span> &middot; FIRST CLEAR +${DAILY_BONUS} CR`
      : `<span style="color:${CYAN}">CLEARED</span> &middot; BEST ${formatTime(best)}`;
    const go = this.touchMode ? 'TAP HERE TO RUN IT' : 'PRESS D TO RUN IT';
    this.dailyBody.innerHTML = `
      <div style="font-size:11px;letter-spacing:5px;color:${CYAN};">DAILY ROUTE &middot; ${date}${
        this.skyLabel ? ` &middot; ${this.skyLabel}` : ''}</div>
      <div style="font-size:15px;letter-spacing:3px;">TODAY: ${status}</div>
      <div style="font-size:13px;letter-spacing:3px;color:#fff;">STREAK ${streak} DAY${streak === 1 ? '' : 'S'}${
        next ? `<span style="opacity:0.6;"> &middot; BONUS AT ${next}</span>` : ''}</div>
      <div style="font-size:12px;letter-spacing:4px;color:${AMBER};opacity:0.85;">${go}</div>`;
  }

  /** Daily Route clock under the checkpoint counter; null hides it */
  setDailyTimer(seconds: number | null, label = 'DAILY') {
    if (seconds === null) {
      this.dailyTimer.style.display = 'none';
      return;
    }
    this.dailyTimer.style.display = 'block';
    this.dailyTimer.innerHTML = `<i></i>${label} ${formatTime(seconds)}`;
  }

  showResults(r: ResultsView | null) {
    if (!r) {
      this.resultsEl.style.display = 'none';
      this.lastGlobal = null;
      return;
    }
    this.resultsEl.style.display = 'flex';
    // the finish popup already played its sting; don't stack it on the results
    this.popupT = 0;
    this.popupEl.style.opacity = '0';
    const tag = (on: boolean, text: string) =>
      on ? `<span style="color:${CYAN};font-size:14px;letter-spacing:4px;margin:0 8px;">${text}</span>` : '';
    const pays: string[] = [];
    if (r.bonus) pays.push(`FIRST CLEAR +${r.bonus} CR`);
    if (r.streakBonus) pays.push(`${r.streak}-DAY STREAK +${r.streakBonus} CR`);
    if (!pays.length) pays.push('ALREADY CLEARED TODAY — TIME RECORDED');
    // highlight the run just finished in the personal top 5
    let marked = false;
    const rows = r.top.map((e, i) => {
      const mine = !marked && Math.abs(e.time - r.time) < 1e-6;
      if (mine) marked = true;
      return `<div style="display:flex;justify-content:space-between;gap:40px;
        color:${mine ? AMBER : '#fff'};opacity:${mine ? 1 : 0.75};">
        <span>${i + 1}. ${e.name}</span><span>${formatTime(e.time)}</span></div>`;
    }).join('');
    this.resultsBody.innerHTML = `
      <div style="font-size:14px;letter-spacing:10px;color:${CYAN};">DAILY ROUTE &middot; ${r.date}</div>
      <div style="font-size:44px;font-weight:900;letter-spacing:8px;margin-top:8px;
        text-shadow:0 0 26px rgba(255,150,40,0.8);">COMPLETE</div>
      <div style="display:flex;justify-content:center;margin-top:16px;">${numerals(formatTime(r.time), 46, '#fff', 1.05, 2.1)}</div>
      <div style="margin-top:8px;font-size:13px;letter-spacing:3px;">${
        tag(r.newDayBest, 'TODAY&#39;S BEST')}${tag(r.newAllTime, 'ALL-TIME BEST')}</div>
      <div style="margin-top:14px;font-size:15px;letter-spacing:3px;color:${AMBER};line-height:1.8;">${pays.join('<br/>')}</div>
      <div style="margin-top:6px;font-size:13px;letter-spacing:3px;color:#fff;">STREAK ${r.streak} DAY${r.streak === 1 ? '' : 'S'}</div>
      <div style="position:relative;margin:22px auto 0;padding:12px 20px;width:max-content;min-width:260px;
        font-size:14px;letter-spacing:3px;line-height:1.9;background:rgba(6,4,10,0.45);" data-lb>
        <div style="font-size:11px;letter-spacing:5px;color:${CYAN};margin-bottom:4px;">TODAY &middot; TOP 5</div>
        ${rows || `<div style="opacity:0.5;">&mdash;</div>`}
        <div style="margin-top:8px;font-size:11px;letter-spacing:3px;color:${CYAN};">ALL-TIME BEST SPRINT &nbsp;
          <span style="color:#fff;">${r.bestSprint !== null ? formatTime(r.bestSprint) : '&mdash;'}</span></div>
      </div>`;
    const lb = this.resultsBody.querySelector('[data-lb]') as HTMLDivElement | null;
    if (lb) brackets(lb, 'rgba(88,230,255,0.45)', 6);
    // the local board re-renders this screen; keep the NYC board if it came first
    if (this.lastGlobal) this.setGlobalBoard(...this.lastGlobal);
  }

  setResultsCountdown(sec: number) {
    const go = this.touchMode ? 'TAP TO CONTINUE' : 'PRESS ENTER TO CONTINUE';
    this.resultsPrompt.textContent = `${go} · ${Math.ceil(sec)}`;
  }

  private attractCreditLine!: HTMLDivElement;
  private garageEl!: HTMLDivElement;
  private partEl!: HTMLDivElement;
  private pauseEl!: HTMLDivElement;
  private coinEl!: HTMLDivElement;
  private playEls: HTMLElement[] = [];
  private shotEl!: HTMLDivElement;
  private cutEl!: HTMLDivElement;
  private taglineEl!: HTMLDivElement;

  /** new showcase shot: quick dip to black + caption */
  setShot(caption: string) {
    this.cutEl.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 450, easing: 'ease-out' });
    this.shotEl.innerHTML = `<span style="width:8px;height:8px;border-radius:50%;background:${RED};box-shadow:0 0 8px ${RED};"></span>${caption}`;
  }
  private hintEl!: HTMLDivElement;
  private dataStampEl!: HTMLDivElement;

  /** map provenance line on the attract screen */
  setDataStamp(text: string) {
    this.dataStampEl.textContent = text;
  }

  showPause(v: boolean) {
    this.pauseEl.style.display = v ? 'flex' : 'none';
  }

  private touchMode = false;

  /** compact layout + touch wording, leaves room for on-screen controls */
  setTouchMode() {
    this.touchMode = true;
    this.coinEl.textContent = 'TAP TO DRIVE';
    this.hintEl.innerHTML =
      'ON-SCREEN PEDALS &nbsp; DRIFT = HANDBRAKE<br/>&#10227; FLIP RESCUE &nbsp; &#10074;&#10074; PAUSE &nbsp; RUN THE BLUE RINGS';
    // compact the cluster and hide the side panels: thumbs need the corners
    this.cluster.style.bottom = '104px';
    this.cluster.style.right = '18px';
    this.cluster.style.transform = 'scale(0.74)';
    this.cluster.style.transformOrigin = 'bottom right';
    this.tripLine.style.display = 'none';
    this.setDaily(...this.dailyArgs);
    this.setEndurance(...this.enduranceArgs);
  }

  /** bowed segmented column — the signature gauge of the cluster.
   *  side -1 bulges left, +1 bulges right, mirroring around the speed. */
  private buildArcGauge(host: HTMLElement, side: -1 | 1): SVGLineElement[] {
    const N = 26, H = 168, BOW = 13, HALF = 7.5;
    let lines = '';
    for (let i = 0; i < N; i++) {
      const t = (i + 0.5) / N;
      const y = 6 + H * (1 - t);
      const cx = 22 + side * BOW * Math.sin(Math.PI * t);
      lines += `<line x1="${(cx - HALF).toFixed(2)}" y1="${y.toFixed(2)}"
        x2="${(cx + HALF).toFixed(2)}" y2="${y.toFixed(2)}"
        stroke="${DIM}" stroke-width="3.4" stroke-linecap="butt"/>`;
    }
    const box = el(host, `width:44px;height:180px;`);
    box.innerHTML = `<svg viewBox="0 0 44 180" width="44" height="180">${lines}</svg>`;
    return Array.from(box.querySelectorAll('line')) as unknown as SVGLineElement[];
  }

  private fillGauge(segs: SVGLineElement[], v01: number, color: string, hotFrom = 2) {
    const n = segs.length;
    const lit = Math.round(Math.max(0, Math.min(1, v01)) * n);
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n;
      const on = i < lit;
      segs[i].setAttribute('stroke', on ? (t >= hotFrom ? RED : color) : DIM);
    }
  }

  /** rotating compass rose, bottom-left */
  private buildCompass() {
    let ticks = '';
    for (let d = 0; d < 360; d += 5) {
      const major = d % 45 === 0;
      const a = ((d - 90) * Math.PI) / 180;
      const r0 = major ? 34 : 38, r1 = 42;
      ticks += `<line x1="${(50 + r0 * Math.cos(a)).toFixed(2)}" y1="${(50 + r0 * Math.sin(a)).toFixed(2)}"
        x2="${(50 + r1 * Math.cos(a)).toFixed(2)}" y2="${(50 + r1 * Math.sin(a)).toFixed(2)}"
        stroke="rgba(255,255,255,${major ? 0.7 : 0.3})" stroke-width="${major ? 1.4 : 0.7}"/>`;
    }
    ['N', 'E', 'S', 'W'].forEach((c, i) => {
      const a = ((i * 90 - 90) * Math.PI) / 180;
      ticks += `<text x="${(50 + 26 * Math.cos(a)).toFixed(2)}" y="${(50 + 26 * Math.sin(a) + 3).toFixed(2)}"
        text-anchor="middle" font-size="9" fill="${c === 'N' ? AMBER : 'rgba(255,255,255,0.75)'}"
        font-family="inherit">${c}</text>`;
    });
    const box = el(this.root, `position:absolute;left:30px;top:74px;width:104px;height:104px;opacity:0.92;`);
    box.innerHTML = `
      <svg viewBox="0 0 100 100" width="104" height="104">
        <circle cx="50" cy="50" r="45" fill="none" stroke="rgba(255,255,255,0.18)" stroke-width="0.8"/>
        <circle cx="50" cy="50" r="20" fill="none" stroke="rgba(255,255,255,0.14)" stroke-width="0.8"/>
        <g id="cring">${ticks}</g>
        <polygon points="50,4 46.5,11 53.5,11" fill="${AMBER}"/>
        <text id="chead" x="50" y="56" text-anchor="middle" font-size="22" font-weight="300"
          fill="${AMBER}" font-family="inherit">N</text>
      </svg>`;
    this.compassRing = box.querySelector('#cring') as SVGGElement;
    this.compassLabel = box.querySelector('#chead') as SVGTextElement;
  }

  /** heading in degrees, 0 = north */
  setCompass(deg: number) {
    const d = ((deg % 360) + 360) % 360;
    this.compassRing.setAttribute('transform', `rotate(${(-d).toFixed(1)} 50 50)`);
    const names = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    this.compassLabel.textContent = names[Math.round(d / 45) % 8];
  }

  /** rev column + numeric readout; the top of the bar is the red zone */
  setRev(rpm: number, gear: number) {
    const r = Math.max(0, Math.min(MAX_RPM, rpm));
    this.fillGauge(this.revGauge, r / MAX_RPM, CYAN, REDLINE_RPM / MAX_RPM);
    this.revReadout.innerHTML =
      `<i></i>` + numerals(Math.round(r), 13, r >= REDLINE_RPM ? RED : CYAN, 1.5, 1.9);
    void gear;
  }

  /** trip + lifetime distance, in miles */
  setOdo(tripMeters: number, totalMeters: number) {
    const mi = (m: number) => (m / 1609.34).toFixed(1);
    this.odo.innerHTML = `<i></i>${mi(totalMeters)} MI`;
    this.tripMiles = mi(tripMeters);
  }

  /** elapsed run time for the drive summary */
  setRunTime(seconds: number) {
    this.runSeconds = seconds;
    const m = Math.floor(seconds / 60);
    const sec = Math.floor(seconds % 60);
    this.tripLine.innerHTML =
      `TRIP ${this.tripMiles} MI &middot; ${m}:${String(sec).padStart(2, '0')}`;
  }

  setSpeed(mph: number, gear: string) {
    // drawn numerals, sized to match the old 78px system face
    this.mph.innerHTML = numerals(Math.round(Math.abs(mph)), 58, '#fff', 1.05, 2.1);
    this.gear.innerHTML = `<i></i>${gear}`;
  }
  setFuel(f01: number) {
    const pc = Math.max(0, Math.min(1, f01));
    const low = pc < 0.22;
    this.fillGauge(this.fuelGauge, pc, low ? RED : AMBER);
    this.fuelReadout.innerHTML =
      `<i></i>` + numerals(Math.round(pc * 100), 13, low ? RED : AMBER, 1.5, 1.9);
    this.fuelLabel.style.color = low ? RED : AMBER;
  }
  setHealth(h01: number) {
    const pc = Math.max(0, Math.min(1, h01));
    const lit = Math.round(pc * this.healthSegs.length);
    for (let i = 0; i < this.healthSegs.length; i++) {
      this.healthSegs[i].style.background = i < lit ? (pc < 0.3 ? RED : CYAN) : DIM;
    }
  }
  setCredits(n: number) {
    this.credits.textContent = `${n.toLocaleString()} CR`;
    this.attractCreditLine.textContent = n > 0
      ? `${n.toLocaleString()} CREDITS · ≈ ${creditsToDollars(n)} OFF REAL SUPRA PARTS & GEAR`
      : 'EARN CREDITS FOR REAL SUPRA PARTS & GEAR';
  }
  setCheckpoints(k: number, n: number, daily = false) {
    this.checkpoints.textContent = `${daily ? 'DAILY CP' : 'CHECKPOINT'} ${k}/${n}`;
  }
  setWarning(w01: number | null) {
    if (w01 === null || w01 <= 0) {
      this.warning.style.display = 'none';
      return;
    }
    this.warning.style.display = 'block';
    this.warning.innerHTML = `&#9888; MIRROR PERIMETER &#9888;<br/>
      <span style="font-size:14px;letter-spacing:3px;">REBOUND AT 30% SPEED — FUEL COST · ${(Math.min(1, w01) * 100).toFixed(0)}%</span>`;
    this.warning.style.opacity = String(0.5 + 0.5 * Math.sin(performance.now() * 0.02));
  }
  /** set by main: lets audio sting checkpoints/credits */
  onPopup?: (text: string) => void;

  popup(text: string) {
    this.popupEl.textContent = text;
    this.popupEl.style.opacity = '1';
    this.popupT = 1.4;
    this.onPopup?.(text);
  }
  flash(strength: number) {
    this.flashEl.animate(
      [{ opacity: String(0.85 * strength) }, { opacity: '0' }],
      { duration: 320, easing: 'ease-out' }
    );
  }
  showAttract(v: boolean) {
    this.attractEl.style.display = v ? 'flex' : 'none';
    for (const e of this.playEls) e.style.visibility = v ? 'hidden' : '';
    document.body.classList.toggle('nr-attract', v);
  }
  /** landing-screen garage: progress cells + what's next */
  setGarage(owned: string[], setsCleared: number) {
    const have = new Set(owned);
    const cells = PARTS.map((p) => `<span title="${p.name}" style="display:inline-block;width:18px;height:6px;margin-right:4px;
      background:${have.has(p.id) ? (p.enduranceOnly ? AMBER : CYAN) : 'rgba(255,255,255,0.14)'};
      ${have.has(p.id) ? `box-shadow:0 0 8px ${p.enduranceOnly ? AMBER : CYAN};` : ''}"></span>`).join('');
    const next = nextRegularPart(have);
    const stage = Math.max(1, ...PARTS.filter((p) => have.has(p.id)).map((p) => p.stage));
    const nextLine = next
      ? `NEXT: ${next.name.toUpperCase()} &middot; ${setsUntilPart(setsCleared)} SET${setsUntilPart(setsCleared) === 1 ? '' : 'S'} OR A DAILY CLEAR`
      : have.has('turbo') ? 'FULLY RESTORED' : 'NEXT: TURBO REBUILD &middot; FINISH THE ENDURANCE';
    this.garageEl.innerHTML = `<div style="opacity:0.75;margin-bottom:6px;">PROJECT CAR &middot; ${have.size}/${TOTAL_PARTS} RESTORED
      ${have.size ? `&middot; <span style="color:${CYAN}">${STAGES[stage]}</span>` : ''}</div>
      <div>${cells}</div>
      <div class="nr-wide" style="opacity:0.55;margin-top:6px;font-size:10px;">${nextLine}</div>`;
  }

  /** in-run banner when a part is awarded */
  showPartInstalled(id: string, count: number) {
    const p = PART_BY_ID[id];
    if (!p) return;
    this.partEl.innerHTML = `<div style="font-size:11px;letter-spacing:6px;color:${CYAN};">PART INSTALLED &middot; ${count}/${TOTAL_PARTS}</div>
      <div style="font-size:clamp(16px,4.6vw,24px);font-weight:800;letter-spacing:3px;margin-top:6px;color:#fff;">${p.name.toUpperCase()}</div>
      <div style="font-size:13px;letter-spacing:1px;margin-top:6px;opacity:0.8;text-transform:none;">${p.blurb}</div>`;
    this.partEl.getAnimations().forEach((a) => a.cancel());
    this.partEl.animate([
      { opacity: 0, transform: 'translate(-50%,-10px)' },
      { opacity: 1, transform: 'translate(-50%,0)', offset: 0.08 },
      { opacity: 1, transform: 'translate(-50%,0)', offset: 0.85 },
      { opacity: 0, transform: 'translate(-50%,0)' },
    ], { duration: 5000, fill: 'forwards' });
    this.onPopup?.('PART COMPLETE');
  }

  /** DMV screen after a total; null hides it */
  /** license state from the server (null = offline) */
  setLicense(v: { licensed: boolean; name: string | null; expiresAt: number | null } | null) {
    this.license = v ?? { licensed: false, name: null, expiresAt: null };
    if (!v) {
      this.licenseEl.innerHTML = 'DMV &middot; OFFLINE &mdash; CREDITS HELD ON THIS DEVICE';
    } else if (v.licensed) {
      this.licenseEl.innerHTML = `&#10003; LICENSED &middot; ${(v.name ?? 'DRIVER').toUpperCase()} &nbsp;<span style="opacity:0.6">MANAGE &rsaquo;</span>`;
    } else {
      this.licenseEl.innerHTML = `GET YOUR DMV LICENSE &rsaquo; <span class="nr-wide" style="opacity:0.6">KEEP YOUR CREDITS FOREVER</span>`;
    }
  }

  showTotaled(v: { reason: string; runEarned: number; balance: number } | null) {
    if (!v) {
      this.gameOverEl.style.display = 'none';
      return;
    }
    this.gameOverEl.style.display = 'flex';
    this.goReason.textContent = 'TOTALED';
    this.goSub.textContent = v.reason === 'WRECKED' ? 'THE PROJECT CAR IS SCRAP' : v.reason;
    this.goPrompt.innerHTML =
      `THIS RUN &nbsp;<b style="color:#fff">+${v.runEarned} CR</b> &nbsp;&middot;&nbsp; `
      + `BALANCE <b style="color:#fff">${v.balance.toLocaleString()} CR</b> (≈ ${creditsToDollars(v.balance)} off)`;
    const L = this.license;
    if (L.licensed) {
      // licensed drivers: the recap, no sign-up pitch
      this.goKicker.innerHTML = `LICENSED &middot; ${(L.name ?? 'DRIVER').toUpperCase()}`;
      this.goHeadline.innerHTML = 'Your Credits are safe on your license.';
      this.goNote.innerHTML = '';
      this.goDmvBtn.style.display = 'none';
    } else {
      this.goKicker.innerHTML = 'NYC PUBLIC LIBRARY &middot; DMV';
      this.goHeadline.innerHTML = 'Your Credits are at risk.<br/>Register at the DMV to keep them forever.';
      const exp = L.expiresAt ? new Date(L.expiresAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : null;
      this.goNote.innerHTML = `Guest Credits live only in this browser${exp ? ` and expire ${exp} if you stop playing` : ''}. `
        + 'Clear it or switch devices and they&rsquo;re gone.';
      this.goDmvBtn.style.display = '';
    }
    this.goNote.style.opacity = '0.55';
    this.setDriveAgainReady(false);
  }
  setDriveAgainReady(ready: boolean) {
    this.driveBtn.style.opacity = ready ? '1' : '0.25';
    this.driveBtn.style.pointerEvents = ready ? 'auto' : 'none';
  }
  setFps(fps: number) {
    this.fpsEl.textContent = `${fps.toFixed(0)} FPS`;
  }
  update(dt: number) {
    if (this.popupT > 0) {
      this.popupT -= dt;
      if (this.popupT <= 0) this.popupEl.style.opacity = '0';
    }
  }
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}
