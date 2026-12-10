import * as THREE from 'three';
import type RAPIER_API from '@dimforge/rapier3d-compat';
import { TUNING, G_ALL, G_BUILDING, groups } from './tuning';
import { WATER_Y, EDGES, EDGE_LEN, edgePoint, edgeDir } from './city';
import type { PlayerVehicle } from './vehicle';
import type { CrashSystem } from './crash';

// Spring-arm chase camera. Smooth-lerped position + look target; a ray from the
// car to the (smoothed) camera position is cast against buildings every frame
// and the arm is hard-clamped to the hit point so the camera never enters walls.

const _desired = new THREE.Vector3();
const _carPos = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _origin = new THREE.Vector3();
const _arm = new THREE.Vector3();
const _look = new THREE.Vector3();
const _shake = new THREE.Vector3();

export class ChaseCamera {
  cam: THREE.PerspectiveCamera;
  private smoothedPos = new THREE.Vector3(0, 6, -215);
  private smoothedLook = new THREE.Vector3();
  private ray: RAPIER_API.Ray;

  constructor(private world: RAPIER_API.World, RAPIER: typeof RAPIER_API) {
    this.cam = new THREE.PerspectiveCamera(TUNING.camFovBase, innerWidth / innerHeight, 0.1, 4000);
    this.ray = new RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 });
  }

  /** hard-place the camera behind the car (run start, respawn, tunnel warp) */
  snap(vehicle: PlayerVehicle) {
    vehicle.worldPosition(_carPos);
    vehicle.forwardDir(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 0.01) _fwd.set(0, 0, 1);
    _fwd.normalize();
    this.smoothedPos.copy(_carPos).addScaledVector(_fwd, -TUNING.camDistance);
    this.smoothedPos.y = _carPos.y + TUNING.camHeight + 0.2;
    this.smoothedLook.copy(_carPos).addScaledVector(_fwd, 2.2);
    this.smoothedLook.y = _carPos.y + 1.0;
    this.cam.position.copy(this.smoothedPos);
    this.cam.lookAt(this.smoothedLook);
  }

  /** slow orbit for the attract screen */
  attract(t: number, center: THREE.Vector3) {
    const r = 14;
    const a = t * 0.18;
    _desired.set(center.x + Math.sin(a) * r, center.y + 4.5, center.z + Math.cos(a) * r);
    this.smoothedPos.lerp(_desired, 0.03);
    this.cam.position.copy(this.smoothedPos);
    this.smoothedLook.lerp(_look.set(center.x, center.y + 1, center.z), 0.05);
    this.cam.lookAt(this.smoothedLook);
    this.cam.fov += (58 - this.cam.fov) * 0.02;
    this.cam.updateProjectionMatrix();
  }

  // ---- attract-screen showcase: a rotating reel of cinematic shots ----
  private shotIdx = -1;
  private shotStart = 0;
  private shotEdge = 0;
  private shotSeed = 0;
  /** set by main: a new shot started (caption for the HUD) */
  onShot?: (caption: string) => void;
  private static readonly SHOT_LEN = [9, 7, 8, 7]; // hero, street, aerial, flyover
  private static showcaseEdges: number[] | null = null;

  private pickEdge(minLen: number): number {
    if (!ChaseCamera.showcaseEdges) {
      const named = EDGES.map((_, i) => i).filter((i) => EDGE_LEN[i] > 220 && EDGES[i].name);
      ChaseCamera.showcaseEdges = named.length ? named : EDGES.map((_, i) => i).filter((i) => EDGE_LEN[i] > 150);
    }
    const pool = ChaseCamera.showcaseEdges.filter((i) => EDGE_LEN[i] > minLen);
    const list = pool.length ? pool : ChaseCamera.showcaseEdges;
    this.shotSeed = (this.shotSeed * 9301 + 49297) % 233280;
    return list[Math.floor((this.shotSeed / 233280) * list.length)];
  }

  showcase(t: number, center: THREE.Vector3) {
    if (this.shotIdx < 0) { this.shotIdx = 0; this.shotStart = t; this.shotSeed = Math.floor(t * 1000) % 233280; this.onShot?.('THE PROJECT CAR · \u201988 SUPRA TURBO A'); }
    const kind = this.shotIdx % 4;
    let u = t - this.shotStart;
    if (u > ChaseCamera.SHOT_LEN[kind]) {
      this.shotIdx++;
      this.shotStart = t;
      u = 0;
      const k = this.shotIdx % 4;
      if (k === 1 || k === 3) this.shotEdge = this.pickEdge(k === 3 ? 400 : 220);
      const name = EDGES[this.shotEdge]?.name?.toUpperCase() ?? 'MIDTOWN';
      this.onShot?.([
        'THE PROJECT CAR \u00b7 \u201988 SUPRA TURBO A',
        `STREET LEVEL \u00b7 ${name}`,
        'REAL MIDTOWN MANHATTAN \u00b7 1,700 BUILDINGS',
        `FLYOVER \u00b7 ${name}`,
      ][k]);
    }
    const k = this.shotIdx % 4;
    if (k === 0) {
      // low 3/4 hero orbit around the car, arm clamped so it never enters a wall
      const a = 0.9 + u * 0.22;
      _origin.set(center.x, center.y + 1.0, center.z);
      _arm.set(Math.sin(a), 0.22, Math.cos(a)).normalize();
      let d = 9;
      this.ray.origin.x = _origin.x; this.ray.origin.y = _origin.y; this.ray.origin.z = _origin.z;
      this.ray.dir.x = _arm.x; this.ray.dir.y = _arm.y; this.ray.dir.z = _arm.z;
      const hit = this.world.castRay(this.ray, d, true, undefined, groups(G_ALL, G_BUILDING));
      if (hit) d = Math.max(3.2, hit.timeOfImpact - 0.5);
      this.cam.position.copy(_origin).addScaledVector(_arm, d);
      _look.set(center.x, center.y + 0.7, center.z);
      this.cam.fov = 46;
    } else if (k === 2) {
      // high aerial over the skyline, slow orbit
      const a = 0.6 + u * 0.035 + this.shotIdx;
      this.cam.position.set(Math.sin(a) * 820, 560 + u * 3, Math.cos(a) * 820);
      _look.set(0, 60, 0);
      this.cam.fov = 50;
    } else {
      // dolly along a real street: low (street) or high (flyover)
      const e = this.shotEdge;
      const len = EDGE_LEN[e];
      const speed = k === 1 ? 16 : 26;
      const s = Math.min(len - 1, 10 + u * speed);
      edgePoint(e, s, _desired);
      edgeDir(e, s, _dir);
      const h = k === 1 ? 4.5 : 140;
      this.cam.position.set(_desired.x, _desired.y + h, _desired.z);
      _look.set(_desired.x + _dir.x * (k === 1 ? 80 : 160), _desired.y + (k === 1 ? 6 : 40), _desired.z + _dir.z * (k === 1 ? 80 : 160));
      this.cam.fov = k === 1 ? 70 : 58;
    }
    this.cam.lookAt(_look);
    this.cam.updateProjectionMatrix();
    // keep the hero orbit's smoothing state from swooping when it returns
    this.smoothedPos.copy(center).add(_arm.set(0, 4.5, 14));
    this.smoothedLook.copy(center);
  }

  /** leaving attract: next visit starts from the hero shot */
  resetShowcase() { this.shotIdx = -1; }

  update(dt: number, vehicle: PlayerVehicle, crash: CrashSystem) {
    const t = TUNING;
    vehicle.worldPosition(_carPos);

    if (crash.crashCamActive) {
      // impact override: swing to the dramatic angle, keep looking at the car
      this.smoothedPos.lerp(crash.crashCamPos, 1 - Math.exp(-6 * dt));
      this.smoothedLook.lerp(_look.copy(_carPos).add(_dir.set(0, 0.8, 0)), 1 - Math.exp(-10 * dt));
      this.applyShake(crash.shake);
      this.cam.lookAt(this.smoothedLook);
      this.cam.fov += (55 - this.cam.fov) * (1 - Math.exp(-4 * dt));
      this.cam.updateProjectionMatrix();
      return;
    }

    vehicle.forwardDir(_fwd);
    _fwd.y = 0;
    if (_fwd.lengthSq() < 0.01) _fwd.set(0, 0, 1);
    _fwd.normalize();

    // in a drift, trail the velocity vector for cinematic framing
    vehicle.velocity(_vel);
    _vel.y = 0;
    const speed01 = Math.min(1, vehicle.speed / t.maxSpeed);
    _dir.copy(_fwd);
    if (vehicle.drifting && _vel.lengthSq() > 4) {
      _vel.normalize();
      _dir.lerp(_vel, t.camDriftTrail).normalize();
    }
    // reversing: look behind
    if (vehicle.forwardSpeed < -2) _dir.copy(_fwd).multiplyScalar(-1);

    const dist = t.camDistance * (1 + 0.4 * speed01);
    const height = t.camHeight * (1 - 0.18 * speed01) + 0.2;
    _desired.copy(_carPos).addScaledVector(_dir, -dist);
    _desired.y = _carPos.y + height;

    // teleport detection (spawn/respawn): snap instead of flying across the map
    if (this.smoothedPos.distanceToSquared(_carPos) > 60 * 60) {
      this.smoothedPos.copy(_desired);
      this.smoothedLook.copy(_carPos);
    }

    // spring-arm smoothing (latency presses the view on hard accel)
    const k = 1 - Math.exp(-t.camLag * dt);
    this.smoothedPos.lerp(_desired, k);

    // collision: car -> camera; clamp arm so we never enter a building
    _origin.copy(_carPos).add(_look.set(0, 0.9, 0));
    _arm.copy(this.smoothedPos).sub(_origin);
    const armLen = _arm.length();
    if (armLen > 0.3) {
      _arm.divideScalar(armLen);
      this.ray.origin.x = _origin.x;
      this.ray.origin.y = _origin.y;
      this.ray.origin.z = _origin.z;
      this.ray.dir.x = _arm.x;
      this.ray.dir.y = _arm.y;
      this.ray.dir.z = _arm.z;
      const hit = this.world.castRay(this.ray, armLen, true, undefined, groups(G_ALL, G_BUILDING));
      if (hit) {
        const d = Math.max(0.8, hit.timeOfImpact - 0.35);
        this.smoothedPos.copy(_origin).addScaledVector(_arm, d);
      }
    }
    // keep the camera out of the road, but follow the car into the tunnel
    // sub-layer instead of snapping back to street level
    const minY = Math.min(0.4, _carPos.y + 0.9);
    if (this.smoothedPos.y < minY) this.smoothedPos.y = minY;
    // past the seawall the camera stays locked above the surface while the car sinks
    if (vehicle.underwater && this.smoothedPos.y < WATER_Y + 0.7) {
      this.smoothedPos.y = WATER_Y + 0.7;
    }

    // look target slightly ahead of the car
    _look.copy(_carPos).addScaledVector(_fwd, 2.2 + 4 * speed01);
    _look.y = _carPos.y + 1.0;
    this.smoothedLook.lerp(_look, 1 - Math.exp(-8 * dt));

    // shake: crash + high-speed rumble
    this.applyShake(crash.shake + speed01 * speed01 * 0.045);
    this.cam.lookAt(this.smoothedLook);

    // FOV widens with speed
    const fovT = Math.pow(speed01, 1.25);
    const targetFov = t.camFovBase + (t.camFovMax - t.camFovBase) * fovT + (vehicle.drifting ? 2 : 0);
    this.cam.fov += (targetFov - this.cam.fov) * (1 - Math.exp(-5 * dt));
    this.cam.updateProjectionMatrix();
  }

  private applyShake(mag: number) {
    _shake.set(
      (Math.random() - 0.5) * mag * 0.3,
      (Math.random() - 0.5) * mag * 0.22,
      (Math.random() - 0.5) * mag * 0.3
    );
    this.cam.position.copy(this.smoothedPos).add(_shake);
  }

  resize() {
    this.cam.aspect = innerWidth / innerHeight;
    this.cam.updateProjectionMatrix();
  }
}
