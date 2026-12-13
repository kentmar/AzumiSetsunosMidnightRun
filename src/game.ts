import * as THREE from 'three';
import { TUNING } from './tuning';
import {
  BORDER, inPocket, SPAWN as CITY_SPAWN, SPAWN_YAW, nearestEdgePoint, elevationAt, type City,
} from './city';
import type { PlayerVehicle } from './vehicle';
import type { CrashSystem } from './crash';
import type { Hud } from './hud';
import type { Input } from './input';
import {
  DailyStore, buildDailyRoute, localDateKey, type LeaderboardSource,
} from './daily';
import { CreditWallet, EARN, type EarnKind } from './credits';
import { api } from './api';
import {
  buildEnduranceRoute, ENDURANCE_LAPS, ENDURANCE_LAP_CREDITS, ENDURANCE_FINISH_CREDITS,
  type EnduranceRoute, routeTo,
} from './endurance';

// Arcade shell: attract -> running -> totaled -> free respawn.
// Owns the Credit wallet (earned, provisional), fuel, the checkpoint sprint, gas pickups, and the boundary.
// A run is either the endless arcade sprint or today's seeded Daily Route
// (D on the attract screen), which ends on a results screen.

export type GameState = 'attract' | 'running' | 'gameover' | 'results';
export type RunMode = 'arcade' | 'daily' | 'endurance';

const KEY_ENDURANCE = 'nightrun-endurance';
interface EnduranceSave { best: number | null; paidDay: string | null }
function loadEndurance(): EnduranceSave {
  try { return { best: null, paidDay: null, ...JSON.parse(localStorage.getItem(KEY_ENDURANCE) ?? '{}') }; }
  catch { return { best: null, paidDay: null }; }
}

const CHECKPOINT_COUNT = 6;
/** DMV screen: Drive again unlocks after this beat (intentional micro-friction) */
const DRIVE_AGAIN_DELAY = 1.5;
/** endurance: fastest believable average speed between gates (m/s ≈ 250 mph) */
const MAX_GATE_SPEED = 112;
const SPAWN = CITY_SPAWN;

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

export class Game {
  state: GameState = 'attract';
  /** earned Credits (provisional until the server ledger ships) */
  wallet = new CreditWallet();
  /** Credits earned since the current run started */
  runEarned = 0;
  fuel = 100;
  simTime = 0;
  /** set by main: snaps the chase camera behind the car after any teleport */
  onRespawn?: () => void;

  private cpIndex = 0;
  private cpTargets: THREE.Vector3[] = [];
  private ring: THREE.Mesh;
  private beacon: THREE.Mesh;
  private gasCans: { mesh: THREE.Mesh; pos: THREE.Vector3 }[] = [];
  /** seconds the DMV screen has been up */
  private goAge = 0;
  /** DMV desk (set by main) + live directions to it */
  dmvTarget: THREE.Vector3 | null = null;
  navLine: THREE.Vector3[] | null = null;
  private navT = 0;
  private navOn = false;
  private goReason: string | null = null;
  private warn01 = 0;
  private bounceCd = 0;
  private portalCd = 0;
  private sinking = 0; // seconds under the river; 0 = on land
  /** lifetime distance in metres, persisted across sessions */
  odoMeters = (() => {
    const v = Number(localStorage.getItem('nightrun-odometer'));
    return Number.isFinite(v) ? v : 0;
  })();
  private odoSaveT = 0;
  private lastTrip = 0;
  private runTime = 0;

  /** daily-return persistence: streak, per-day bests, all-time sprint */
  daily = new DailyStore();
  /** where Daily Route times are posted + read back (local only for now) */
  leaderboard: LeaderboardSource = this.daily;
  mode: RunMode = 'arcade';
  /** date the current Daily Route belongs to (fixed at GO, survives midnight) */
  private runDate = localDateKey();
  /** sim-time on the current checkpoint set; pauses and slow-mo don't count */
  private sprintTime = 0;
  private resultsCountdown = 0;

  /** the Midtown Night Loop (built once from the road graph) */
  private route: EnduranceRoute | null = null;
  private routeGas: { mesh: THREE.Mesh; pos: THREE.Vector3; cooldown: number }[] = [];
  private endurance = loadEndurance();
  /** laps completed in the current endurance run */
  private lapsDone = 0;
  private lapTimes: number[] = [];
  private lapStart = 0;
  private lastGateTime = 0;

  constructor(
    private scene: THREE.Scene,
    private city: City,
    private vehicle: PlayerVehicle,
    private crash: CrashSystem,
    private hud: Hud,
    input: Input
  ) {
    // checkpoint ring + sky beacon
    // blue wireframe sphere you drive through (2× the old ring)
    this.ring = new THREE.Mesh(
      new THREE.SphereGeometry(8.4, 18, 12),
      new THREE.MeshBasicMaterial({
        color: 0x3d9bff, wireframe: true, transparent: true, opacity: 0.8,
      })
    );
    this.ring.visible = false;
    scene.add(this.ring);
    this.beacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.9, 1.6, 260, 10, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0x3d9bff,
        transparent: true,
        opacity: 0.16,
        blending: THREE.AdditiveBlending,
        side: THREE.DoubleSide,
        depthWrite: false,
      })
    );
    this.beacon.visible = false;
    scene.add(this.beacon);

    // gas pickups
    const gasMat = new THREE.MeshBasicMaterial({ color: 0x53ff8e });
    for (let i = 0; i < 8; i++) {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.55, 0.75, 0.4), gasMat);
      const pos = this.city.randomLanePoint();
      mesh.position.set(pos.x, pos.y + 0.9, pos.z);
      this.scene.add(mesh);
      this.gasCans.push({ mesh, pos });
    }

    input.onPress('Enter', () => {
      if (this.state === 'attract') this.start();
      else if (this.state === 'gameover') this.driveAgain();
      else if (this.state === 'results') this.backToAttract();
    });
    input.onPress('KeyD', () => {
      if (this.state === 'attract') this.start('daily');
    });
    input.onPress('KeyE', () => {
      if (this.state === 'attract') this.start('endurance');
    });
    this.hud.onEnduranceTap = () => {
      if (this.state === 'attract') this.start('endurance');
    };
    this.hud.onDriveAgain = () => this.driveAgain();
    this.hud.onGoDmv = () => this.goToDmv();
    input.onPress('KeyR', () => {
      if (this.state !== 'running') return;
      // the surface rescue just nudges you upward, which strands you inside a
      // tunnel — put the car back on the bore centreline facing the exit
      this.vehicle.worldPosition(_v);
      const t = this.city.tunnelRescue(_v);
      if (t) {
        this.vehicle.reset(t.pos, t.yaw);
        this.onRespawn?.();
        this.hud.popup('TUNNEL RESCUE');
      } else this.vehicle.rescue();
    });

    this.hud.setCredits(this.wallet.balance);
    this.wallet.onSync = (me) => {
      this.hud.setCredits(me.balance);
      this.hud.setLicense({ licensed: me.player.licensed, name: me.player.displayName, expiresAt: me.expiresAt });
      this.syncGarage();
    };
    this.wallet.onPart = (id) => {
      this.syncGarage();
      if (this.state === 'running' || this.state === 'results') this.hud.showPartInstalled(id, this.wallet.garage.length);
    };
    this.syncGarage();
    this.hud.setLicense(null);
    this.refreshDaily();
    this.refreshEndurance();
    this.hud.showAttract(true);
    this.vehicle.reset(SPAWN, SPAWN_YAW);
  }

  /** attract-screen daily panel: today's status + streak */
  private refreshDaily() {
    const today = localDateKey();
    this.hud.setDaily(today, this.daily.streak(today), this.daily.dayBest(today));
  }

  private refreshEndurance() {
    this.hud.setEndurance(this.endurance.best, this.endurance.paidDay === localDateKey());
  }

  /** build the loop on first use (Dijkstra over ~1k nodes: a few ms) */
  private ensureRoute(): EnduranceRoute {
    if (this.route) return this.route;
    this.route = buildEnduranceRoute(this.city.portals);
    const mat = new THREE.MeshBasicMaterial({ color: 0x53ff8e });
    for (const pos of this.route.gas) {
      // bigger than the arcade cans: you hit these at 100 mph
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1.1, 1.5, 0.8), mat);
      mesh.position.set(pos.x, pos.y + 1.2, pos.z);
      mesh.visible = false;
      this.scene.add(mesh);
      this.routeGas.push({ mesh, pos, cooldown: 0 });
    }
    return this.route;
  }

  private setRaceGas(on: boolean) {
    for (const c of this.gasCans) c.mesh.visible = !on;
    for (const c of this.routeGas) { c.mesh.visible = on; c.cooldown = 0; }
  }

  /** GM mode on/off (main.ts). Any run that saw GM is tainted: no Credits, parts or board times */
  gmActive = false;
  private gmUsed = false;
  setGm(on: boolean) {
    this.gmActive = on;
    if (on) this.gmUsed = true;
  }

  private start(mode: RunMode = 'arcade') {
    this.runEarned = 0;
    this.gmUsed = this.gmActive;
    this.fuel = 100;
    this.vehicle.fuelEmpty = false;
    this.sinking = 0;
    this.vehicle.body.setLinearDamping(0);
    this.crash.repair();
    this.vehicle.tripMeters = 0;
    this.lastTrip = 0;
    this.runTime = 0;
    this.vehicle.reset(SPAWN, SPAWN_YAW);
    this.mode = mode;
    this.setRaceGas(mode === 'endurance');
    if (mode === 'endurance') {
      const r = this.ensureRoute();
      this.vehicle.reset(r.start, r.startYaw);
      this.cpTargets = r.checkpoints.map((c) => c.clone());
      this.lapsDone = 0;
      this.lapTimes = [];
      this.lapStart = 0;
      this.lastGateTime = 0;
      this.startSet();
    } else if (mode === 'daily') {
      this.runDate = localDateKey();
      this.cpTargets = buildDailyRoute(this.runDate, this.checkpointPool(), SPAWN);
      this.startSet();
    } else this.rollCheckpoints();
    this.state = 'running';
    this.hud.showAttract(false);
    this.hud.showTotaled(null);
    this.hud.showResults(null);
    this.hud.setCredits(this.wallet.balance);
    this.hud.popup(mode === 'daily' ? 'DAILY ROUTE — GO!'
      : mode === 'endurance' ? `MIDTOWN NIGHT LOOP — LAP 1/${ENDURANCE_LAPS}` : 'GO!');
    this.onRespawn?.();
  }

  /** DMV screen's Drive again: free respawn once the screen has been up a beat */
  private driveAgain() {
    if (this.state !== 'gameover') return;
    this.continueRun();
  }

  /** totaled screen's Go to the DMV: back on the street with a route to the library */
  goToDmv() {
    if (this.state === 'gameover') this.continueRun();
    if (!this.dmvTarget) return;
    this.navOn = true;
    this.navT = 0;
    this.updateNav(0);
    this.hud.popup('ROUTE SET — DMV AT THE PUBLIC LIBRARY, 5TH AVE & 41ST');
  }

  /** reached the desk: directions done */
  arrivedAtDmv() {
    this.navOn = false;
    this.navLine = null;
  }

  private updateNav(dt: number) {
    if (!this.navOn || !this.dmvTarget) return;
    this.navT -= dt;
    if (this.navT > 0) return;
    this.navT = 1.5; // re-route as the car moves
    this.vehicle.worldPosition(_v);
    this.navLine = routeTo(_v, this.dmvTarget!);
  }

  /** free respawn; the penalty is losing the run in progress, never Credits */
  private continueRun() {
    this.runEarned = 0;
    this.fuel = 100;
    this.vehicle.fuelEmpty = false;
    this.sinking = 0;
    this.vehicle.body.setLinearDamping(0);
    this.crash.repair();
    // respawn on the nearest real road, heading along it
    this.vehicle.worldPosition(_v);
    _v.x = THREE.MathUtils.clamp(_v.x, BORDER.minX + 80, BORDER.maxX - 80);
    _v.z = THREE.MathUtils.clamp(_v.z, BORDER.minZ + 80, BORDER.maxZ - 80);
    const road = nearestEdgePoint(_v);
    const yaw = Math.atan2(road.dir.x, road.dir.z);
    this.vehicle.reset(road.point, yaw);
    this.state = 'running';
    this.goReason = null;
    this.hud.showTotaled(null);
    // a total ends the race (no respawns in endurance); back to free roam
    if (this.mode === 'endurance') {
      this.mode = 'arcade';
      this.setRaceGas(false);
    }
    // an arcade total costs the checkpoint set you were on
    if (this.mode === 'arcade') this.rollCheckpoints();
    this.hud.popup('BACK ON THE STREET');
    this.onRespawn?.();
  }

  /** current checkpoint ring position (minimap) */
  get checkpointTarget(): THREE.Vector3 | null {
    return this.state === 'running' ? this.cpTargets[this.cpIndex] ?? null : null;
  }

  /** racing line for the current lap (minimap), or null outside a race */
  get raceLine(): THREE.Vector3[] | null {
    if (this.state !== 'running' || this.mode !== 'endurance' || !this.route) return null;
    return this.route.lines[Math.min(this.lapsDone, this.route.lines.length - 1)];
  }

  /** gas pickup positions (minimap) */
  get gasPositions(): THREE.Vector3[] {
    if (this.mode === 'endurance') return this.routeGas.filter((c) => c.cooldown <= 0).map((c) => c.pos);
    return this.gasCans.map((c) => c.pos);
  }

  /** wired to CrashSystem.onTotaled */
  onTotaled(reason: string) {
    if (this.state !== 'running') return;
    this.state = 'gameover';
    this.goReason = reason;
    this.goAge = 0;
    this.hud.setWarning(null);
    this.hud.setDailyTimer(null);
    this.hud.showTotaled({
      reason: this.mode === 'endurance'
        ? `${reason} — RACE OVER ON LAP ${this.lapsDone + 1} OF ${ENDURANCE_LAPS}` : reason,
      runEarned: this.runEarned,
      balance: this.wallet.balance,
    });
  }

  /** installed parts → car visuals/handling + garage panel */
  private syncGarage() {
    const g = this.wallet.garage;
    if (g.join() !== this.garageKey) {
      this.garageKey = g.join();
      this.vehicle.setGarage(g);
    }
    this.hud.setGarage(g, this.wallet.setsCleared);
  }
  private garageKey = '-';

  /** pay Credits (capped per day) + HUD feedback; returns amount paid */
  private pay(amount: number, label: string, kind: EarnKind, ref?: string, detail?: number): number {
    if (this.gmUsed) {
      if (label) this.hud.popup(`${label} — GM RUN, NO CREDITS`);
      return 0;
    }
    const paid = this.wallet.earn(kind, amount, ref, detail);
    this.runEarned += paid;
    this.hud.setCredits(this.wallet.balance);
    if (label) this.hud.popup(paid > 0 ? `${label} +${paid} CR` : `${label} — DAILY CAP REACHED`);
    return paid;
  }

  /** junctions eligible for checkpoints (shared by arcade + Daily Route) */
  private checkpointPool(): THREE.Vector3[] {
    return this.city.intersections.filter(
      (p) =>
        p.x > BORDER.minX + 100 && p.x < BORDER.maxX - 100 &&
        p.z > BORDER.minZ + 100 && p.z < BORDER.maxZ - 100
    );
  }

  private rollCheckpoints() {
    this.cpTargets = [];
    const pool = this.checkpointPool();
    for (let i = 0; i < CHECKPOINT_COUNT && pool.length; i++) {
      const idx = Math.floor(Math.random() * pool.length);
      this.cpTargets.push(pool.splice(idx, 1)[0].clone());
    }
    this.startSet();
  }

  private startSet() {
    this.cpIndex = 0;
    this.sprintTime = 0;
    this.pointRingAtCurrent();
    if (this.mode === 'endurance') this.hud.setLap(1, ENDURANCE_LAPS, 0, this.cpTargets.length);
    else this.hud.setCheckpoints(0, this.cpTargets.length, this.mode === 'daily');
  }

  /** Daily Route crossed the last ring: bank the time, pay out, show results */
  private finishDaily() {
    const date = this.runDate;
    const res = this.daily.completeDaily(date, this.sprintTime);
    const paid = (res.bonus ? this.pay(res.bonus, '', 'daily_first', date) : 0)
      + (res.streakBonus ? this.pay(res.streakBonus, '', 'streak', date, res.streak) : 0);
    // the cap may have clipped it: show what actually landed
    if (paid < res.bonus + res.streakBonus) {
      res.streakBonus = Math.max(0, paid - res.bonus);
      res.bonus = Math.min(res.bonus, paid);
    }
    // sting only — the results screen is the visual, a popup would sit on it
    this.hud.onPopup?.('DAILY ROUTE COMPLETE');
    this.state = 'results';
    this.resultsCountdown = 15;
    this.ring.visible = false;
    this.beacon.visible = false;
    this.hud.setDailyTimer(null);
    this.hud.setWarning(null);
    this.hud.showResults({ ...res, date, top: [], bestSprint: this.daily.bestSprint });
    this.postRace('daily', res.time, date, 'NYC TOP 5 · TODAY');
    // async so a server board can slot in; the local one resolves next tick
    const lb = this.leaderboard;
    lb.submit(date, res.time)
      .then(() => lb.top(date, 5))
      .then((top) => {
        if (this.state === 'results') {
          this.hud.showResults({ ...res, date, top, bestSprint: this.daily.bestSprint });
        }
      })
      .catch(() => { /* board unavailable: the local result is already shown */ });
  }

  /** post a finished time to the server board (licensed only) and show it */
  private postRace(board: 'daily' | 'endurance', time: number, date: string | undefined, title: string) {
    if (this.gmUsed) {
      this.hud.setGlobalBoard(title, null, 'GM run: not posted to the leaderboard.');
      return;
    }
    if (!this.wallet.online) return;
    if (!this.wallet.licensed) {
      this.hud.setGlobalBoard(title, null, 'Get your DMV license to post this time to the NYC leaderboard.');
      return;
    }
    api.race(board, time, date)
      .then((r) => { if (this.state === 'results') this.hud.setGlobalBoard(title, r.top); })
      .catch(() => { /* local result already on screen */ });
  }

  /** crossed the line on the final lap: bank the time, pay out, results */
  private finishEndurance() {
    const total = this.sprintTime;
    const today = localDateKey();
    const prevBest = this.endurance.best;
    const newBest = !this.gmUsed && (prevBest === null || total < prevBest);
    if (newBest) this.endurance.best = total;
    let finishPay = 0;
    if (this.endurance.paidDay !== today && !this.gmUsed) {
      finishPay = this.pay(ENDURANCE_FINISH_CREDITS, '', 'endurance_finish', today);
      this.endurance.paidDay = today;
    }
    try { localStorage.setItem(KEY_ENDURANCE, JSON.stringify(this.endurance)); } catch { /* private */ }
    this.hud.onPopup?.('ENDURANCE COMPLETE');
    this.state = 'results';
    this.resultsCountdown = 20;
    this.ring.visible = false;
    this.beacon.visible = false;
    this.setRaceGas(false);
    this.hud.setDailyTimer(null);
    this.hud.setWarning(null);
    this.hud.showEnduranceResults({
      total, laps: this.lapTimes.slice(), best: this.endurance.best, newBest,
      lapCredits: ENDURANCE_LAP_CREDITS * ENDURANCE_LAPS, finishPay, runEarned: this.runEarned,
    });
    this.postRace('endurance', total, undefined, 'NYC TOP 5 · ALL TIME');
  }

  private backToAttract() {
    this.state = 'attract';
    this.mode = 'arcade';
    this.setRaceGas(false);
    this.goReason = null;
    this.sinking = 0;
    this.vehicle.body.setLinearDamping(0);
    this.crash.repair();
    this.vehicle.reset(SPAWN, SPAWN_YAW);
    this.hud.showTotaled(null);
    this.hud.showResults(null);
    this.hud.setDailyTimer(null);
    this.refreshDaily();
    this.refreshEndurance();
    this.hud.showAttract(true);
    this.ring.visible = false;
    this.beacon.visible = false;
    this.onRespawn?.();
  }

  private pointRingAtCurrent() {
    const t = this.cpTargets[this.cpIndex];
    if (!t) return;
    const g = elevationAt(t.x, t.z);
    this.ring.position.set(t.x, g + 5.0, t.z);
    this.beacon.position.set(t.x, g + 130, t.z);
    this.ring.visible = true;
    this.beacon.visible = true;
  }

  /** passed the current endurance checkpoint */
  private enduranceGate() {
    const r = this.route!;
    const i = this.cpIndex;
    // plausibility: the gate only counts once the average speed since the last
    // gate is believable (~250 mph cap). The tunnel exit is a warp, so exempt.
    // The real check is server-side (PRD P8); this just stops casual teleports.
    if (i > 0 && i !== r.tunnelEntry + 1) {
      const a = this.cpTargets[i - 1], b = this.cpTargets[i];
      const dist = Math.hypot(b.x - a.x, b.z - a.z);
      if (dist / Math.max(1e-3, this.sprintTime - this.lastGateTime) > MAX_GATE_SPEED) return;
    }
    this.lastGateTime = this.sprintTime;
    this.cpIndex++;
    if (r.lapEnds.includes(i)) {
      const lapTime = this.sprintTime - this.lapStart;
      this.lapStart = this.sprintTime;
      this.lapTimes.push(lapTime);
      this.lapsDone++;
      this.pay(ENDURANCE_LAP_CREDITS, '', 'endurance_lap');
      if (this.lapsDone >= ENDURANCE_LAPS) {
        this.finishEndurance();
        return;
      }
      const next = this.lapsDone + 1;
      this.hud.popup(next === ENDURANCE_LAPS
        ? `FINAL LAP — TAKE THE LINCOLN TUNNEL · +${ENDURANCE_LAP_CREDITS} CR`
        : `LAP ${next}/${ENDURANCE_LAPS} · +${ENDURANCE_LAP_CREDITS} CR`);
    } else if (i === r.tunnelEntry) {
      this.hud.popup('INTO THE LINCOLN TUNNEL');
    } else {
      this.hud.popup('CHECKPOINT');
    }
    this.hud.setLap(this.lapsDone + 1, ENDURANCE_LAPS, this.cpIndex, this.cpTargets.length);
    this.pointRingAtCurrent();
  }

  fixedUpdate(dt: number) {
    this.simTime += dt;
    if (this.state !== 'running') return;
    this.sprintTime += dt;

    // fuel — descending conserves it, climbing burns extra (real DEM slope)
    if (!this.crash.totaled) {
      const slopeEco = THREE.MathUtils.clamp(1 - this.vehicle.slope * 26, 0.4, 1.8);
      this.fuel -= (TUNING.fuelDrainBase + this.vehicle.speed * TUNING.fuelDrainSpeed * slopeEco) * dt;
      if (this.fuel <= 0) {
        this.fuel = 0;
        this.vehicle.fuelEmpty = true;
        if (this.vehicle.speed < 1.2) this.crash.forceTotal('OUT OF FUEL');
      }
    }

    // odometer: fold this frame's trip distance into the lifetime total
    const dTrip = Math.max(0, this.vehicle.tripMeters - this.lastTrip);
    this.lastTrip = this.vehicle.tripMeters;
    this.odoMeters += dTrip;
    this.odoSaveT += dt;
    if (this.odoSaveT > 5) {
      this.odoSaveT = 0;
      localStorage.setItem('nightrun-odometer', String(Math.round(this.odoMeters)));
    }

    this.vehicle.worldPosition(_v);

    // north/south mirror perimeter (east/west is the river — handled below)
    const B = BORDER;
    // the library pocket past 40th St is open: no mirror there
    const dEdge = inPocket(_v.x, Math.min(_v.z, B.minZ)) ? B.maxZ - _v.z : Math.min(_v.z - B.minZ, B.maxZ - _v.z);
    // the race runs along 40th and 23rd, right by the border: only warn when close
    const band = this.mode === 'endurance' ? 25 : 140;
    this.warn01 = THREE.MathUtils.clamp(1 - dEdge / band, 0, 1);
    this.bounceCd -= dt;
    if (dEdge < 0 && this.bounceCd <= 0 && !this.crash.totaled) {
      this.bounceCd = 1.2;
      const vel = this.vehicle.velocity(_v2);
      vel.z = -vel.z;
      vel.multiplyScalar(0.3);
      if (vel.length() < 7) vel.setLength(7); // always clears the wall
      this.vehicle.body.setTranslation(
        { x: _v.x, y: _v.y, z: THREE.MathUtils.clamp(_v.z, B.minZ + 3, B.maxZ - 3) },
        true
      );
      this.vehicle.body.setLinvel({ x: vel.x, y: Math.abs(vel.y) * 0.2, z: vel.z }, true);
      this.fuel = Math.max(0, this.fuel - 8);
      this.crash.resync(0.5); // the rebound is scripted, not a collision
      this.hud.popup('MIRROR PERIMETER — FUEL −8');
      this.hud.flash(0.6);
    }

    // river edges: smash the seawall fence, then you're sinking — camera stays
    // above the surface; a few seconds under and the run is over
    // past a shoreline and not inside a bore (the tunnels run out under the
    // river, so a depth test would either miss drownings or drown drivers)
    const inWater = !this.crash.godMode && !this.city.inTunnel(_v) &&
      (_v.x < this.city.shoreWest(_v.z) || _v.x > this.city.shoreEast(_v.z));
    this.vehicle.underwater = inWater;
    if (inWater && !this.crash.totaled) {
      if (this.sinking === 0) {
        this.city.breakFence(_v, 12);
        this.vehicle.body.setLinearDamping(1.6);
        this.hud.popup('SEAWALL BREACHED');
        this.hud.flash(0.5);
      }
      this.sinking += dt;
      if (this.sinking > 2.4) {
        this.crash.forceTotal(_v.x < 0 ? 'THE HUDSON CLAIMS ANOTHER' : 'LOST TO THE EAST RIVER');
      }
    } else if (this.sinking > 0 && !inWater) {
      this.sinking = 0;
      this.vehicle.body.setLinearDamping(0);
    }

    // tunnel warp: Lincoln ↔ Queens–Midtown
    this.portalCd -= dt;
    if (this.portalCd <= 0 && !this.crash.totaled && this.city.portals.length >= 2) {
      for (let i = 0; i < this.city.portals.length; i++) {
        const p = this.city.portals[i];
        const dx = _v.x - p.pos.x;
        const dz = _v.z - p.pos.z;
        if (dx * dx + dz * dz < 90) {
          const other = this.city.portals[(i + 1) % this.city.portals.length];
          const speed = Math.max(10, this.vehicle.speed * 0.85);
          const ex = Math.sin(other.exitYaw);
          const ez = Math.cos(other.exitYaw);
          // the light wall delivers you to the OTHER tunnel's street mouth
          const dest = other.mouth ?? other.pos;
          const dx2 = dest.x + ex * 12, dz2 = dest.z + ez * 12;
          // land on the terrain at the far mouth, not at y=0 inside a hill
          this.vehicle.reset(_v2.set(dx2, elevationAt(dx2, dz2), dz2), other.exitYaw);
          this.vehicle.body.setLinvel({ x: ex * speed, y: 0, z: ez * speed }, true);
          this.portalCd = 4;
          this.crash.resync(0.6); // the heading flip is not an impact
          this.hud.popup(`${p.name} → ${other.name}`);
          this.hud.flash(0.8);
          this.onRespawn?.();
          break;
        }
      }
    }

    // checkpoints
    const cp = this.cpTargets[this.cpIndex];
    if (cp && !this.crash.totaled) {
      const dx = _v.x - cp.x;
      const dz = _v.z - cp.z;
      // race gates are wider: 12th Ave / the FDR are multi-lane
      const r2 = this.mode === 'endurance' ? 16 * 16 : 72;
      if (dx * dx + dz * dz < r2 && this.mode === 'endurance') {
        this.enduranceGate();
      } else if (dx * dx + dz * dz < r2) {
        this.cpIndex++;
        this.hud.setCheckpoints(this.cpIndex, this.cpTargets.length, this.mode === 'daily');
        if (this.cpIndex >= this.cpTargets.length && this.mode === 'daily') {
          this.finishDaily();
          return;
        } else if (this.cpIndex >= this.cpTargets.length) {
          const record = this.daily.recordSprint(this.sprintTime);
          this.pay(EARN.sprintSet, record ? 'BEST SPRINT' : 'SET CLEARED', 'sprint_set');
          this.rollCheckpoints();
        } else {
          this.hud.popup('CHECKPOINT');
          this.pointRingAtCurrent();
        }
      }
    }

    // race gas: on the racing line, back after a short cooldown so every lap has it
    if (this.mode === 'endurance') {
      for (const can of this.routeGas) {
        if (can.cooldown > 0) {
          can.cooldown -= dt;
          if (can.cooldown <= 0) can.mesh.visible = true;
          continue;
        }
        const dx = _v.x - can.pos.x;
        const dz = _v.z - can.pos.z;
        if (dx * dx + dz * dz < 7 * 7) {
          this.fuel = Math.min(100, this.fuel + 45);
          this.vehicle.fuelEmpty = this.fuel <= 0;
          this.hud.popup('FUEL +45');
          can.cooldown = 25;
          can.mesh.visible = false;
        }
      }
    }

    // gas pickups
    for (const can of this.gasCans) {
      if (this.mode === 'endurance') break;
      const dx = _v.x - can.pos.x;
      const dz = _v.z - can.pos.z;
      if (dx * dx + dz * dz < 14) {
        this.fuel = Math.min(100, this.fuel + 45);
        this.vehicle.fuelEmpty = this.fuel <= 0;
        this.hud.popup('FUEL +45');
        const np = this.city.randomLanePoint();
        can.pos.copy(np);
        can.mesh.position.set(np.x, np.y + 0.9, np.z);
      }
    }
  }

  /** real-time (unscaled) per-frame update */
  update(dt: number, mphSource: PlayerVehicle) {
    if (this.state === 'running') this.updateNav(dt);
    // spinny bits
    this.ring.rotation.y += dt * 0.5;
    const bob = Math.sin(performance.now() * 0.004) * 0.15;
    for (const can of this.gasCans) {
      can.mesh.rotation.y += dt * 2;
      can.mesh.position.y = can.pos.y + 0.9 + bob;
    }
    for (const can of this.routeGas) {
      can.mesh.rotation.y += dt * 2;
      can.mesh.position.y = can.pos.y + 1.2 + bob;
    }

    if (this.state === 'running') {
      const mph = mphSource.forwardSpeed * 2.237;
      this.hud.setSpeed(mph, mphSource.forwardSpeed < -0.5 ? 'R' : `G${mphSource.gear + 1}`);
      this.hud.setFuel(this.fuel / 100);
      this.hud.setRev(mphSource.rpm, mphSource.gear);
      this.hud.setOdo(mphSource.tripMeters, this.odoMeters);
      this.runTime += dt;
      this.hud.setRunTime(this.runTime);
      // compass: north is -z in this world
      mphSource.forwardDir(_v2);
      this.hud.setCompass((Math.atan2(_v2.x, -_v2.z) * 180) / Math.PI);
      this.hud.setHealth(this.crash.health / 100);
      this.hud.setWarning(this.warn01 > 0 ? this.warn01 : null);
      this.hud.setDailyTimer(this.mode === 'arcade' ? null : this.sprintTime,
        this.mode === 'endurance' ? 'RACE' : 'DAILY');
    } else if (this.state === 'results') {
      this.resultsCountdown -= dt;
      this.hud.setResultsCountdown(Math.max(0, this.resultsCountdown));
      if (this.resultsCountdown <= 0) this.backToAttract();
    } else if (this.state === 'gameover') {
      this.goAge += dt;
      this.hud.setDriveAgainReady(this.goAge >= DRIVE_AGAIN_DELAY);
    }
    this.hud.update(dt);
  }
}
