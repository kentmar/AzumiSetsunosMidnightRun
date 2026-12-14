import * as THREE from 'three';
import type RAPIER_API from '@dimforge/rapier3d-compat';
import { G_ALL, G_BUILDING, G_GROUND, G_TRAFFIC, G_CHASSIS, G_PART, groups } from './tuning';
import type { PlayerVehicle } from './vehicle';
import type { CrashSystem } from './crash';
import type { Hud } from './hud';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { NYPL, POCKET, BORDER, elevationAt } from './city';

// New York Public Library — Stephen A. Schwarzman Building (Carrère & Hastings, 1911),
// as a drivable building on its real block: the west side of Fifth Ave between 40th
// and 42nd (the map border opens a pocket around it). Drive up Fifth, turn in through
// the porch between the lions, and the DMV license desk waits in the Rose Main
// Reading Room.
//
// Plan (local metres; +x = east = Fifth Ave front, -z = north = 42nd St):
// perimeter ranges around two light courts, split by a central hall, with the Rose
// Main Reading Room along the west (Bryant Park) side. Two levels: the ground floor
// (Astor Hall, ring corridors, the book stacks) and a third floor at y 8 (gallery over
// Astor Hall → McGraw Rotunda → Rose Main Reading Room), reached by the south grand
// staircase. The real building has more floors; here the upper ones share one level.
// Layout follows the building's published room arrangement; sizes are approximate.

const ORIGIN = new THREE.Vector3(NYPL.cx, 0, NYPL.cz); // y = floor, set in the constructor
const HX = NYPL.hx;   // half depth (east-west)
const HZ = NYPL.hz;   // half length (north-south)
const H = 14;    // ceiling
const DOOR = 7;  // half width of the Fifth Ave entrance
const COURT_X0 = -20, COURT_X1 = 18, COURT_Z0 = 10, COURT_Z1 = 46;
/** DMV desk: against the west wall of the Rose Main Reading Room (local) */
const DESK = { x: -36.2, z: 0 };

/** drawn riser height of every drivable stair */
const TREAD_RISE = 0.16;
/** grand-staircase landing and third floor (local y) */
const STAIR_LANDING_Y = 4;
const DECK_Y = 8;
/** north edge of the gallery over Astor Hall (clear of the Astor columns) */
const GALLERY_ZN = -7.5;
/** Rose Main Reading Room: third floor of the west range, under its own raised ceiling */
const RR = { x0: -HX, x1: COURT_X0, z0: -COURT_Z1, z1: COURT_Z1 };
const RR_CEIL = 18.8; // just under the roof cap
/** DMV stop circle in the reading room: park inside it and hold the brake */
const DESK_ZONE = new THREE.Vector3(-31, DECK_Y, 0);
const PAD_R0 = 3.2, PAD_R1 = 4.2;
const HOLD_T = 1.0; // seconds of brake to open the DMV

const GOLD = 0xd9b26a;
const MARBLE = 0xe9dfc8;

type Prop = { body: RAPIER_API.RigidBody; mesh: THREE.InstancedMesh; i: number };

const _m = new THREE.Matrix4();
const _p = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _s = new THREE.Vector3(1, 1, 1);
const _v = new THREE.Vector3();

function canvasTex(w: number, h: number, draw: (g: CanvasRenderingContext2D) => void, repeat = false) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  draw(c.getContext('2d')!);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) t.wrapS = t.wrapT = THREE.RepeatWrapping;
  return t;
}

/** seeded rng so the art is the same every run */
function rng(seed: number) {
  return () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
}

export class Library {
  readonly origin = ORIGIN;
  /** world position of the DMV desk (minimap badge + directions) */
  readonly desk = new THREE.Vector3();
  /** fired when the car pulls up to the DMV desk (opens the sign-up screen) */
  onDesk?: () => void;
  private group = new THREE.Group();
  private deskArmed = true;
  private wasInside = false;
  private deskPad!: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private deskFill!: THREE.Mesh<THREE.RingGeometry, THREE.MeshBasicMaterial>;
  private deskHold = 0;
  private deskPrompted = false;
  private beam!: THREE.Mesh<THREE.CylinderGeometry, THREE.MeshBasicMaterial>;
  private props: Prop[] = [];
  private books: Set<number> = new Set();
  private knocked = 0;
  private cd = 0;
  // lap race around the ring corridor
  private lapGates: THREE.Vector3[] = [];
  private lapMarker: THREE.Mesh;
  private lapIdx = 0;
  private lapT = 0;
  private lapOn = false;
  private best = Number(localStorage.getItem('nightrun-nypl-best') || 0);
  private time = 0;

  constructor(scene: THREE.Scene, private world: RAPIER_API.World, private R: typeof RAPIER_API) {
    // floor sits just above the highest ground under the building
    let top = -Infinity;
    for (let x = -HX; x <= HX + 12; x += 4) for (let z = -HZ; z <= HZ; z += 4)
      top = Math.max(top, elevationAt(ORIGIN.x + x, ORIGIN.z + z));
    ORIGIN.y = top + 0.08;
    this.desk.set(ORIGIN.x + DESK_ZONE.x, ORIGIN.y + DESK_ZONE.y, ORIGIN.z + DESK_ZONE.z);
    this.group.position.copy(ORIGIN);
    scene.add(this.group);
    this.buildShell();
    this.buildGrandStair();
    this.buildThirdFloor();
    this.buildStacks();
    this.buildArt();
    this.buildFurniture();
    this.lapMarker = new THREE.Mesh(
      new THREE.TorusGeometry(4.5, 0.18, 8, 48),
      new THREE.MeshBasicMaterial({ color: 0x5cf2ff, transparent: true, opacity: 0.85 })
    );
    this.group.add(this.lapMarker);
    // ground-floor ring laps: Astor Hall → north range → book stacks → south range
    // (gates under the stairs and the reading room sit low and small)
    for (const [x, z, s] of [[28, -30, 1], [28, -50, 1], [-29, -50, 1], [-29, 0, 0.5], [-29, 50, 1], [21, 50, 0.5], [21, 30, 0.5]] as const)
      this.lapGates.push(new THREE.Vector3(x, s, z));
    this.placeMarker();

    this.buildFacade();
    this.buildDesk();
    this.buildPocketWalls();
  }

  /** close the pocket past the north border: past 42nd St, past Fifth Ave and past 6th Ave */
  private buildPocketWalls() {
    const lx = (x: number) => x - ORIGIN.x, lz = (z: number) => z - ORIGIN.z;
    const x0 = lx(POCKET.x0), x1 = lx(POCKET.x1), zN = lz(POCKET.z0 + 1), zS = lz(BORDER.minZ - 1);
    // the ground falls ~5 m toward 6th Ave: run the walls well below the library floor
    const yB = -9, yT = 15, Hw = yT - yB, yc = (yB + yT) / 2;
    // north cap: across the far side of 42nd St, 6th Ave to Fifth Ave
    this.solid((x0 + x1) / 2, yc, zN, x1 - x0, Hw, 1, 0xff3a4a, 0x08040a);
    this.fixed((x0 + x1) / 2, yc, zN, (x1 - x0) / 2, Hw / 2, 0.5);
    // east and west caps: from the border line up to the north cap
    for (const x of [x0, x1]) {
      this.solid(x, yc, (zN + zS) / 2, 1, Hw, zS - zN, 0xff3a4a, 0x08040a);
      this.fixed(x, yc, (zN + zS) / 2, 0.5, Hw / 2, (zS - zN) / 2);
    }
  }

  /** true while the car is inside the building */
  contains(p: THREE.Vector3) {
    return p.x - ORIGIN.x > -HX - 1 && p.x - ORIGIN.x < HX + 1 && Math.abs(p.z - ORIGIN.z) < HZ + 1 && Math.abs(p.y - ORIGIN.y) < 20;
  }

  // ---------- construction ----------

  private fixed(x: number, y: number, z: number, hx: number, hy: number, hz: number, member = G_BUILDING) {
    const body = this.world.createRigidBody(this.R.RigidBodyDesc.fixed().setTranslation(ORIGIN.x + x, ORIGIN.y + y, ORIGIN.z + z));
    const c = this.world.createCollider(this.R.ColliderDesc.cuboid(hx, hy, hz), body);
    c.setCollisionGroups(groups(member, G_ALL));
    return c;
  }

  /** dark solid with gold hidden-line edges */
  private solid(x: number, y: number, z: number, w: number, h: number, d: number, edge = GOLD, fill = 0x120d09) {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: fill }));
    m.position.set(x, y, z);
    const l = new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), new THREE.LineBasicMaterial({ color: edge }));
    m.add(l);
    this.group.add(m);
    return m;
  }

  private buildShell() {
    // marble floor: checkerboard, both physics ground and visual
    const floorTex = canvasTex(256, 256, (g) => {
      g.fillStyle = '#2a2219'; g.fillRect(0, 0, 256, 256);
      g.fillStyle = '#5c4f3d'; g.fillRect(0, 0, 128, 128); g.fillRect(128, 128, 128, 128);
      g.strokeStyle = '#8a7350'; g.lineWidth = 3; g.strokeRect(0, 0, 256, 256);
    }, true);
    floorTex.repeat.set(HX / 2, HZ / 2);
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(HX * 2 + 12, HZ * 2), new THREE.MeshBasicMaterial({ map: floorTex }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.x = 6;
    this.group.add(floor);
    this.fixed(6, -0.5, 0, HX + 6, 0.5, HZ, G_GROUND);
    // terrace + plinth skirt down to the street (hides the gap on sloped ground)
    this.solid(6, -2, 0, HX * 2 + 12, 3.9, HZ * 2, MARBLE, 0x15100b);

    // coffered ceiling at H, except over the reading room, which rises to RR_CEIL
    for (const [x0, x1, z0, z1] of [[COURT_X0, HX, -HZ, HZ], [-HX, COURT_X0, -HZ, RR.z0], [-HX, COURT_X0, RR.z1, HZ]] as const)
      this.ceiling(x0, x1, z0, z1, H);
    this.ceiling(RR.x0, RR.x1, RR.z0, RR.z1, RR_CEIL);

    // outer walls (east wall split by the entrance)
    const T = 0.6;
    this.wall(-HX - T / 2, 0, T, HZ * 2);
    this.wall(0, -HZ - T / 2, HX * 2, T);
    this.wall(0, HZ + T / 2, HX * 2, T);
    const eastLen = HZ - DOOR;
    this.wall(HX + T / 2, -(DOOR + eastLen / 2), T, eastLen);
    this.wall(HX + T / 2, DOOR + eastLen / 2, T, eastLen);
    // entrance terrace: low balustrades flank the drive in from Fifth Ave
    for (const sz of [-1, 1]) {
      this.solid(HX + 6, 0.6, sz * (DOOR + T / 2), 12, 1.2, T, MARBLE);
      this.fixed(HX + 6, 0.6, sz * (DOOR + T / 2), 6, 0.6, T / 2);
    }
    this.buildFrontSteps();

    // the two light courts: solid blocks the corridors wrap around
    for (const sz of [-1, 1]) {
      const z0 = sz * COURT_Z0, z1 = sz * COURT_Z1;
      const cx = (COURT_X0 + COURT_X1) / 2, cz = (z0 + z1) / 2;
      const w = COURT_X1 - COURT_X0, d = Math.abs(z1 - z0);
      this.solid(cx, H / 2, cz, w, H, d, GOLD, 0x0f0b08);
      this.fixed(cx, H / 2, cz, w / 2, H / 2, d / 2);
      // court windows: glowing panes on the faces the ground corridors see, and on the
      // west face up in the reading room (the spine faces carry the rotunda murals)
      this.arcade(cx, cz, w, d, false, sz > 0 ? [1, 3] : [1, 2]);
      this.arcade(cx, cz, w, d, false, [0], DECK_Y, 0.85);
    }
    // arcades of arches along the outer walls (the west wall's are up in the reading room)
    this.arcade(0, 0, HX * 2 - 0.1, HZ * 2 - 0.1, true, [1, 2, 3]);
    const rrCx = -29;
    this.arcade(rrCx, 0, 2 * (rrCx - (-HX + 0.05)), RR.z1 - RR.z0, true, [0], DECK_Y, 0.85);

    // Astor Hall: marble columns flanking the entrance axis
    for (const x of [22, 32]) for (const z of [-9, 9]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.7, 0.8, H, 16), new THREE.MeshBasicMaterial({ color: 0x1a140d }));
      col.position.set(x, H / 2, z);
      col.add(new THREE.LineSegments(new THREE.EdgesGeometry(col.geometry, 30), new THREE.LineBasicMaterial({ color: MARBLE })));
      for (const y of [0.4, H - 0.6]) this.solid(x, y, z, 2.2, 0.8, 2.2, MARBLE);
      this.group.add(col);
      const b = this.world.createRigidBody(this.R.RigidBodyDesc.fixed().setTranslation(ORIGIN.x + x, ORIGIN.y + H / 2, ORIGIN.z + z));
      this.world.createCollider(this.R.ColliderDesc.cylinder(H / 2, 0.8), b).setCollisionGroups(groups(G_BUILDING, G_ALL));
    }

    // room names, painted above the openings
    this.sign('ASTOR HALL', 37.4, 5.8, 0, -Math.PI / 2);
    this.sign('ROSE MAIN READING ROOM', COURT_X0 + 0.3, DECK_Y + 4.2, 0, Math.PI / 2);
    this.sign('ROSE MAIN READING ROOM', -HX + 0.4, DECK_Y + 7.5, 0, Math.PI / 2);
    this.sign('BOOK STACKS', COURT_X0 + 0.3, 5.6, 0, Math.PI / 2);
    this.sign('GOTTESMAN HALL', 37.4, 10, -30, -Math.PI / 2);
    this.sign('PERIODICALS', 0, 10, HZ - 0.4, Math.PI);
    this.sign('MAP DIVISION', 0, 10, -HZ + 0.4, 0);
  }

  private wall(x: number, z: number, w: number, d: number) {
    this.solid(x, H / 2, z, w, H, d);
    this.fixed(x, H / 2, z, w / 2, H / 2, d / 2);
  }

  // ---------- drivable stairs ----------

  /**
   * One flight of stairs you can drive. The car rides a smooth ramp collider whose
   * plane passes through the middle of every riser, so a wheel is never more than
   * half a riser (8 cm) off a drawn tread; the treads themselves are only drawn.
   * (x, z) is the middle of the bottom edge, dir the uphill direction.
   * `base` fills the flight down to that height (a solid marble stair) instead of a
   * floating slab; `rails` puts balustrades on the [left, right] sides (facing uphill).
   */
  private flight(o: {
    x: number; z: number; dir: [number, number]; run: number; width: number; y0: number; y1: number;
    base?: number; rails?: [boolean, boolean]; edge?: number; fill?: number;
  }) {
    const [dx, dz] = o.dir;
    const rise = o.y1 - o.y0;
    const n = Math.max(1, Math.round(rise / TREAD_RISE));
    const r = rise / n, go = o.run / n;
    const yaw = Math.atan2(-dz, dx); // local +x (s) → dir
    const qYaw = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    // world-local point at (along s, height y, across t: +t = left when facing uphill)
    const at = (s: number, y: number, t = 0) => new THREE.Vector3(o.x + dx * s + dz * t, y, o.z + dz * s - dx * t);

    // --- visual: treads as boxes in the flight's own frame ---
    const boxes: THREE.BufferGeometry[] = [];
    for (let i = 0; i < n; i++) {
      const top = o.y0 + (i + 1) * r;
      const bot = o.base ?? top - 0.55;
      const b = new THREE.BoxGeometry(go, top - bot, o.width);
      b.translate((i + 0.5) * go, (top + bot) / 2, 0);
      boxes.push(b);
    }
    const geo = mergeGeometries(boxes)!;
    boxes.forEach((b) => b.dispose());
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ color: o.fill ?? 0x1a140d }));
    mesh.add(new THREE.LineSegments(new THREE.EdgesGeometry(geo), new THREE.LineBasicMaterial({ color: o.edge ?? MARBLE })));
    mesh.position.set(o.x, 0, o.z);
    mesh.quaternion.copy(qYaw);
    this.group.add(mesh);

    // --- physics: one ramp from half a tread before the first riser to half a tread before the top ---
    const s0 = -go / 2, s1 = o.run - go / 2;
    const len = Math.hypot(s1 - s0, rise), a = Math.atan2(rise, s1 - s0);
    const th = 0.3;
    const q = qYaw.clone().multiply(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), a));
    const nrm = new THREE.Vector3(-Math.sin(a), Math.cos(a), 0).applyQuaternion(qYaw); // plane normal
    const mid = at((s0 + s1) / 2, (o.y0 + o.y1) / 2);
    const slab = (c: THREE.Vector3, hx: number, hy: number, hz: number, rot: THREE.Quaternion, member = G_GROUND) => {
      const body = this.world.createRigidBody(this.R.RigidBodyDesc.fixed()
        .setTranslation(ORIGIN.x + c.x, ORIGIN.y + c.y, ORIGIN.z + c.z)
        .setRotation({ x: rot.x, y: rot.y, z: rot.z, w: rot.w }));
      this.world.createCollider(this.R.ColliderDesc.cuboid(hx, hy, hz).setFriction(1), body)
        .setCollisionGroups(groups(member, G_ALL));
    };
    slab(mid.clone().addScaledVector(nrm, -th), len / 2 + 0.05, th, o.width / 2, q);
    // flat top half-tread, so there is no gap between the ramp and the floor it meets
    slab(at(o.run - go / 4, o.y1 - th), go / 4 + 0.05, th, o.width / 2, qYaw);
    // solid flights: block the sides in steps that stay under the ramp plane
    if (o.base !== undefined) {
      const chunk = 4;
      for (let i = 0; i < n; i += chunk) {
        const j = Math.min(n, i + chunk);
        const top = o.y0 + i * r; // below the ramp everywhere in this chunk
        if (top - o.base < 0.05) continue;
        slab(at((i + j) / 2 * go, (top + o.base) / 2), (j - i) * go / 2, (top - o.base) / 2, o.width / 2, qYaw, G_BUILDING);
      }
    }

    // --- balustrades: posts + handrail, and a collider following the slope ---
    if (o.rails) {
      const pts: number[] = [];
      o.rails.forEach((on, k) => {
        if (!on) return;
        const t = (k === 0 ? 1 : -1) * (o.width / 2 - 0.15);
        const H1 = 1.1;
        const rampY = (s: number) => o.y0 + (s - s0) / (s1 - s0) * rise;
        for (let s = 0; s <= o.run + 1e-6; s += Math.max(go, 1.2)) {
          const y = o.y0 + Math.min(n, Math.ceil(s / go + 1e-6)) * r;
          const p0 = at(s, y, t), p1 = at(s, rampY(s) + H1, t);
          pts.push(p0.x, p0.y, p0.z, p1.x, p1.y, p1.z);
        }
        const e0 = at(0, rampY(0) + H1, t), e1 = at(o.run, rampY(o.run) + H1, t);
        pts.push(e0.x, e0.y, e0.z, e1.x, e1.y, e1.z);
        // newel globes at both ends
        for (const s of [0, o.run]) {
          const g = new THREE.Mesh(new THREE.SphereGeometry(0.22, 10, 8), new THREE.MeshBasicMaterial({ color: 0x5cf2ff }));
          g.position.copy(at(s, rampY(s) + H1 + 0.3, t));
          this.group.add(g);
        }
        slab(mid.clone().addScaledVector(nrm, H1 / 2).add(at(0, 0, t).sub(at(0, 0, 0))), len / 2, H1 / 2, 0.15, q, G_BUILDING);
      });
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: MARBLE, transparent: true, opacity: 0.85 })));
    }
    return { treads: n, go, rise: r };
  }

  /** straight balustrade on a level floor, from (x0,z0) to (x1,z1) at height y */
  private rail(x0: number, z0: number, x1: number, z1: number, y: number) {
    const len = Math.hypot(x1 - x0, z1 - z0);
    const pts: number[] = [];
    const n = Math.max(1, Math.round(len / 1.2));
    for (let i = 0; i <= n; i++) {
      const px = x0 + (x1 - x0) * i / n, pz = z0 + (z1 - z0) * i / n;
      pts.push(px, y, pz, px, y + 1.1, pz);
    }
    pts.push(x0, y + 1.1, z0, x1, y + 1.1, z1, x0, y + 0.15, z0, x1, y + 0.15, z1);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: MARBLE, transparent: true, opacity: 0.85 })));
    const body = this.world.createRigidBody(this.R.RigidBodyDesc.fixed()
      .setTranslation(ORIGIN.x + (x0 + x1) / 2, ORIGIN.y + y + 0.55, ORIGIN.z + (z0 + z1) / 2)
      .setRotation(new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.atan2(-(z1 - z0), x1 - x0))));
    this.world.createCollider(this.R.ColliderDesc.cuboid(len / 2, 0.55, 0.15), body).setCollisionGroups(groups(G_BUILDING, G_ALL));
  }

  /** level marble slab you can drive on (top at y) */
  private deck(x0: number, x1: number, z0: number, z1: number, y: number) {
    const w = x1 - x0, d = z1 - z0, t = 0.5;
    this.solid((x0 + x1) / 2, y - t / 2, (z0 + z1) / 2, w, t, d, MARBLE, 0x1a140d);
    const tex = canvasTex(256, 256, (g) => {
      g.fillStyle = '#2a2219'; g.fillRect(0, 0, 256, 256);
      g.fillStyle = '#5c4f3d'; g.fillRect(0, 0, 128, 128); g.fillRect(128, 128, 128, 128);
      g.strokeStyle = '#8a7350'; g.lineWidth = 3; g.strokeRect(0, 0, 256, 256);
    }, true);
    tex.repeat.set(w / 4, d / 4);
    const top = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ map: tex }));
    top.rotation.x = -Math.PI / 2;
    top.position.set((x0 + x1) / 2, y + 0.01, (z0 + z1) / 2);
    this.group.add(top);
    this.fixed((x0 + x1) / 2, y - t / 2, (z0 + z1) / 2, w / 2, t / 2, d / 2, G_GROUND);
  }

  /** Fifth Ave: a broad flight of marble steps from the sidewalk up to the terrace */
  private buildFrontSteps() {
    const top = HX + 12; // terrace edge
    const roadY = elevationAt(ORIGIN.x + top + 6, ORIGIN.z) - ORIGIN.y;
    const rise = Math.max(TREAD_RISE, -roadY);
    const run = 6;
    this.flight({ x: top + 6, z: 0, dir: [-1, 0], run, width: (DOOR + 4) * 2, y0: -rise, y1: 0, base: -rise - 0.6 });
  }

  /**
   * South grand staircase, after the twin marble stairs of Astor Hall. A switchback in
   * the east range: flight A climbs south from Astor Hall to a landing against the
   * 40th St wall, flight B doubles back north to a third-floor gallery above the hall.
   * The ground corridor stays open under flight B and the landing.
   */
  private buildGrandStair() {
    const zFoot = 13, run = 30, zTurn = zFoot + run; // 43
    const xA0 = 31, xA1 = HX - 0.6, xB0 = 23, xB1 = 29;
    // flight A: solid marble, Astor Hall (y 0) → landing (y 4)
    this.flight({ x: (xA0 + xA1) / 2, z: zFoot, dir: [0, 1], run, width: xA1 - xA0, y0: 0, y1: STAIR_LANDING_Y, base: -0.05, rails: [false, true] });
    // landing against the south wall
    this.deck(xB0, HX - 0.6, zTurn, HZ, STAIR_LANDING_Y);
    this.rail(xB0, zTurn, xB0, HZ, STAIR_LANDING_Y);
    this.rail(xB1, zTurn, xA0, zTurn, STAIR_LANDING_Y);
    // flight B: floating slab, landing (y 4) → gallery (y 8)
    this.flight({ x: (xB0 + xB1) / 2, z: zTurn, dir: [0, -1], run, width: xB1 - xB0, y0: STAIR_LANDING_Y, y1: DECK_Y, rails: [true, true], fill: 0x120d09 });
    // third-floor gallery over Astor Hall, between the court block and the Fifth Ave wall
    const zN = GALLERY_ZN;
    this.deck(COURT_X1, HX - 0.6, zN, zFoot, DECK_Y);
    this.rail(COURT_X1, zN, HX - 0.6, zN, DECK_Y);
    this.rail(COURT_X1, zFoot, xB0, zFoot, DECK_Y);
    this.rail(xB1, zFoot, HX - 0.6, zFoot, DECK_Y);
    this.rail(HX - 0.8, zN, HX - 0.8, zFoot, DECK_Y); // balcony over the entrance
    this.sign('McGRAW ROTUNDA', COURT_X1 + 0.3, DECK_Y + 4.2, 1.25, Math.PI / 2);
    // the DMV is upstairs now: point the way from Astor Hall
    const dmv = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.75),
      new THREE.MeshBasicMaterial({ map: this.badgeTex('DMV · UP THE STAIRS'), transparent: true })
    );
    dmv.position.set((xA0 + xA1) / 2, 4.3, zFoot - 0.25); dmv.rotation.y = Math.PI;
    this.group.add(dmv);
    this.sign('GRAND STAIRCASE', (xA0 + xA1) / 2, 6.2, zFoot - 0.2, Math.PI);
  }

  /** dark coffered ceiling over a rectangle at height y, with a collider above it */
  private ceiling(x0: number, x1: number, z0: number, z1: number, y: number) {
    const w = x1 - x0, d = z1 - z0, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const p = new THREE.Mesh(new THREE.PlaneGeometry(w, d), new THREE.MeshBasicMaterial({ color: 0x0c0907, side: THREE.DoubleSide }));
    p.rotation.x = Math.PI / 2; p.position.set(cx, y, cz);
    this.group.add(p);
    const pts: number[] = [];
    for (let x = x0; x <= x1 + 1e-6; x += 3) pts.push(x, y - 0.05, z0, x, y - 0.05, z1);
    for (let z = z0; z <= z1 + 1e-6; z += 3) pts.push(x0, y - 0.05, z, x1, y - 0.05, z);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0x4a3a22 })));
    this.fixed(cx, y + 0.5, cz, w / 2, 0.5, d / 2);
  }

  /**
   * Third floor: the McGraw Rotunda floor spans the hall between the courts, joining the
   * gallery over Astor Hall to the Rose Main Reading Room, which runs the length of the
   * west range under its own tall ceiling.
   */
  private buildThirdFloor() {
    this.deck(COURT_X0, COURT_X1, -COURT_Z0, COURT_Z0, DECK_Y);
    this.rail(COURT_X1, -COURT_Z0, COURT_X1, GALLERY_ZN, DECK_Y); // drop into Astor Hall
    this.deck(RR.x0, RR.x1, RR.z0, RR.z1, DECK_Y);
    // the reading room's shell above the ground-floor ceiling: the wall over the courts
    // and the rotunda opening, and the end walls over the north and south ranges
    // (set on the court side so the reading room's window arches stay in front of it)
    this.solid(RR.x1 + 0.3, (H + RR_CEIL) / 2, 0, 0.6, RR_CEIL - H, RR.z1 - RR.z0, GOLD, 0x0f0b08);
    for (const z of [RR.z0, RR.z1]) {
      const cx = (RR.x0 + RR.x1) / 2, w = RR.x1 - RR.x0, h = RR_CEIL - DECK_Y;
      this.solid(cx, DECK_Y + h / 2, z, w, h, 0.6, GOLD, 0x0f0b08);
      this.fixed(cx, DECK_Y + h / 2, z, w / 2, h / 2, 0.3);
    }
  }

  /** ground floor under the reading room: shelving the length of both walls */
  private buildStacks() {
    const spines = ['#8c1f1f', '#1f4d8c', '#2f6b34', '#b08a3a', '#5a2b6e', '#7a4a22', '#3a3a3a', '#a8452d'];
    const base = canvasTex(512, 512, (g) => {
      g.fillStyle = '#0d0a07'; g.fillRect(0, 0, 512, 512);
      const r = rng(21);
      for (let shelf = 0; shelf < 6; shelf++) {
        const y0 = shelf * (512 / 6);
        g.fillStyle = '#6b5530'; g.fillRect(0, y0 + 80, 512, 5);
        for (let x = 2; x < 510;) {
          const w = 6 + r() * 10, h = 40 + r() * 34;
          g.fillStyle = spines[Math.floor(r() * spines.length)];
          g.globalAlpha = 0.55 + r() * 0.35;
          g.fillRect(x, y0 + 80 - h, w - 1.5, h);
          x += w;
        }
        g.globalAlpha = 1;
      }
      g.strokeStyle = '#a07c45'; g.lineWidth = 4; g.strokeRect(0, 0, 512, 512);
    }, true);
    const SH = 6, D = 0.9;
    const runs: [number, number, number][] = [ // x centre, z0, z1
      [-HX + D / 2 + 0.05, RR.z0 + 1, RR.z1 - 1],
      [COURT_X0 - D / 2 - 0.05, RR.z0 + 1, -COURT_Z0 - 1],
      [COURT_X0 - D / 2 - 0.05, COURT_Z0 + 1, RR.z1 - 1],
    ];
    for (const [x, z0, z1] of runs) {
      const len = z1 - z0;
      const tex = base.clone();
      tex.repeat.set(len / 4, 1);
      tex.needsUpdate = true;
      const m = new THREE.Mesh(new THREE.BoxGeometry(D, SH, len), new THREE.MeshBasicMaterial({ map: tex }));
      // the long ±x faces map u along z, so the spines repeat down the run
      m.position.set(x, SH / 2, (z0 + z1) / 2);
      m.add(new THREE.LineSegments(new THREE.EdgesGeometry(m.geometry), new THREE.LineBasicMaterial({ color: 0xa07c45 })));
      this.group.add(m);
      this.fixed(x, SH / 2, (z0 + z1) / 2, D / 2, SH / 2, len / 2);
    }
  }

  /** arch outlines on the faces of a box (outer=true: the inside of the outer walls) */
  private arcade(cx: number, cz: number, w: number, d: number, outer = false, which = [0, 1, 2, 3], y0 = 0, scale = 1) {
    const pts: number[] = [];
    const bay = 6;
    const faces: [number, number, number, number, number][] = [ // x, z, dirx, dirz, length
      [cx - w / 2, cz, 0, 1, d], [cx + w / 2, cz, 0, 1, d],
      [cx, cz - d / 2, 1, 0, w], [cx, cz + d / 2, 1, 0, w],
    ];
    const off = outer ? -0.05 : 0.05;
    faces.forEach(([fx, fz, dx, dz, len], fi) => {
      if (!which.includes(fi)) return;
      // push the line just off the face toward the corridor
      const nx = dz !== 0 ? Math.sign(fx - cx) * (outer ? -1 : 1) * Math.abs(off) : 0;
      const nz = dx !== 0 ? Math.sign(fz - cz) * (outer ? -1 : 1) * Math.abs(off) : 0;
      const n = Math.floor(len / bay);
      for (let i = 0; i < n; i++) {
        const c = -len / 2 + bay * (i + 0.5);
        const r = bay * 0.32, top = 7.5 * scale;
        const px = fx + dx * c + nx, pz = fz + dz * c + nz;
        const P = (u: number, y: number) => [px + dx * u, y0 + y, pz + dz * u];
        pts.push(...P(-r, 0.2), ...P(-r, top), ...P(r, 0.2), ...P(r, top));
        for (let k = 0; k < 12; k++) {
          const a0 = Math.PI * (k / 12), a1 = Math.PI * ((k + 1) / 12);
          pts.push(...P(-r * Math.cos(a0), top + r * Math.sin(a0)), ...P(-r * Math.cos(a1), top + r * Math.sin(a1)));
        }
        // cornice line
        pts.push(...P(-bay / 2, 11.2 * scale), ...P(bay / 2, 11.2 * scale));
      }
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
    this.group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: outer ? GOLD : 0x8fd3ff, transparent: true, opacity: 0.8 })));
  }

  private label(text: string, w: number, h: number, size: number) {
    return canvasTex(w, h, (g) => {
      g.fillStyle = 'rgba(0,0,0,0)'; g.clearRect(0, 0, w, h);
      g.font = `600 ${size}px Georgia, serif`;
      g.fillStyle = '#f0d9a6'; g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, w / 2, h / 2);
    });
  }

  private sign(text: string, x: number, y: number, z: number, ry: number) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(14, 1.6),
      new THREE.MeshBasicMaterial({ map: this.label(text, 1400, 160, 92), transparent: true })
    );
    m.position.set(x, y, z); m.rotation.y = ry;
    this.group.add(m);
  }

  // ---------- art ----------

  private buildArt() {
    // Rose Main Reading Room: painted sky ceiling inside a gilded frame
    const sky = canvasTex(512, 1536, (g) => {
      const gr = g.createLinearGradient(0, 0, 0, 1536);
      gr.addColorStop(0, '#6fa6d6'); gr.addColorStop(0.5, '#a9cbe6'); gr.addColorStop(1, '#7fb0dc');
      g.fillStyle = gr; g.fillRect(0, 0, 512, 1536);
      const r = rng(7);
      for (let i = 0; i < 70; i++) {
        const x = r() * 512, y = r() * 1536, s = 30 + r() * 90;
        const cg = g.createRadialGradient(x, y, 0, x, y, s);
        cg.addColorStop(0, 'rgba(255,244,230,0.85)'); cg.addColorStop(0.6, 'rgba(255,214,190,0.35)'); cg.addColorStop(1, 'rgba(255,255,255,0)');
        g.fillStyle = cg; g.beginPath(); g.arc(x, y, s, 0, Math.PI * 2); g.fill();
      }
    });
    const rrW = HX + COURT_X0; // reading-room width (18 m)
    for (const [z0, z1] of [[-HZ + 8, -2], [2, HZ - 8]]) {
      const len = z1 - z0;
      const panel = new THREE.Mesh(new THREE.PlaneGeometry(rrW - 4, len - 2), new THREE.MeshBasicMaterial({ map: sky, side: THREE.DoubleSide }));
      panel.rotation.x = Math.PI / 2;
      panel.position.set(-HX + rrW / 2, RR_CEIL - 0.15, (z0 + z1) / 2);
      this.group.add(panel);
      this.solid(-HX + rrW / 2, RR_CEIL - 0.3, (z0 + z1) / 2, rrW - 3, 0.3, len - 1, GOLD, 0x3b2a12);
    }
    // chandeliers
    const bulb = new THREE.MeshBasicMaterial({ color: 0xffe2a8 });
    for (let z = -40; z <= 40; z += 13.3) {
      const ch = new THREE.Group();
      ch.position.set(-HX + rrW / 2, RR_CEIL - 4.5, z);
      const ring = new THREE.Mesh(new THREE.TorusGeometry(1.4, 0.06, 6, 24), new THREE.MeshBasicMaterial({ color: GOLD }));
      ring.rotation.x = Math.PI / 2;
      ch.add(ring);
      for (let k = 0; k < 8; k++) {
        const b = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), bulb);
        b.position.set(Math.cos(k * Math.PI / 4) * 1.4, 0.2, Math.sin(k * Math.PI / 4) * 1.4);
        ch.add(b);
      }
      const rod = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.04, 4), new THREE.MeshBasicMaterial({ color: GOLD }));
      rod.position.y = 2; ch.add(rod);
      this.group.add(ch);
    }

    // McGraw Rotunda murals + Gottesman Hall paintings (procedural, in gilt frames)
    let seed = 11;
    const mural = (x: number, z: number, ry: number, w: number, h: number, y = 6) => {
      const r = rng(seed++);
      const tex = canvasTex(512, Math.round(512 * h / w), (g) => {
        const W = g.canvas.width, Hh = g.canvas.height;
        const sk = g.createLinearGradient(0, 0, 0, Hh);
        const hue = 20 + r() * 200;
        sk.addColorStop(0, `hsl(${hue},45%,${55 + r() * 15}%)`); sk.addColorStop(1, `hsl(${hue + 30},50%,78%)`);
        g.fillStyle = sk; g.fillRect(0, 0, W, Hh);
        g.fillStyle = '#fff1c9'; g.beginPath(); g.arc(W * (0.2 + r() * 0.6), Hh * 0.3, 18 + r() * 30, 0, 7); g.fill();
        for (let l = 0; l < 4; l++) {
          g.fillStyle = `hsl(${90 + r() * 80},${25 + l * 8}%,${40 - l * 7}%)`;
          g.beginPath(); g.moveTo(0, Hh);
          for (let x = 0; x <= W; x += 16) g.lineTo(x, Hh * (0.45 + l * 0.13) + Math.sin(x * 0.01 * (1 + r()) + l * 3) * 28 * r());
          g.lineTo(W, Hh); g.fill();
        }
        // figures
        for (let f = 0; f < 5; f++) {
          const fx = W * (0.1 + r() * 0.8), fy = Hh * (0.72 + r() * 0.15);
          g.fillStyle = `hsl(${r() * 360},40%,30%)`;
          g.fillRect(fx - 5, fy - 32, 10, 32); g.beginPath(); g.arc(fx, fy - 38, 7, 0, 7); g.fill();
        }
      });
      const p = new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshBasicMaterial({ map: tex }));
      p.position.set(x, y, z); p.rotation.y = ry;
      p.translateZ(0.12);
      this.group.add(p);
      const fr = this.solid(0, 0, 0, w + 0.6, h + 0.6, 0.15, GOLD, 0x5a3e14);
      fr.position.set(x, y, z); fr.rotation.y = ry;
    };
    // McGraw Rotunda (third floor): murals on the court walls facing the hall
    for (const x of [-12, -2, 8]) {
      mural(x, -COURT_Z0, 0, 7, 5, DECK_Y + 3);
      mural(x, COURT_Z0, Math.PI, 7, 5, DECK_Y + 3);
    }
    // Gottesman Hall: paintings along the east face of the courts
    for (const z of [-40, -31, -22, 22, 31, 40]) mural(COURT_X1, z, Math.PI / 2, 5, 3.6);
  }

  // ---------- breakables ----------

  private dyn(x: number, y: number, z: number, hx: number, hy: number, hz: number, density: number, mesh: THREE.InstancedMesh, i: number, sleep = true) {
    const body = this.world.createRigidBody(
      this.R.RigidBodyDesc.dynamic().setTranslation(ORIGIN.x + x, ORIGIN.y + y, ORIGIN.z + z).setSleeping(sleep).setLinearDamping(0.3).setAngularDamping(0.4)
    );
    const c = this.world.createCollider(this.R.ColliderDesc.cuboid(hx, hy, hz).setDensity(density).setFriction(0.6), body);
    c.setCollisionGroups(groups(G_TRAFFIC, G_GROUND | G_BUILDING | G_CHASSIS | G_TRAFFIC | G_PART));
    this.props.push({ body, mesh, i });
    return this.props.length - 1;
  }

  private buildFurniture() {
    const rrX0 = -HX, rrX1 = COURT_X0, F = DECK_Y; // reading-room floor
    // shelving along the reading room's west wall and the court wall opposite
    const runs: [number, number, number, number][] = [ // x of shelf face, z0, z1, dir (+1 books stick out to +x)
      [rrX0 + 0.5, RR.z0 + 1, -2, 1], [rrX0 + 0.5, 2, RR.z1 - 1, 1],
      [rrX1 - 0.5, RR.z0 + 1, -COURT_Z0 - 1, -1], [rrX1 - 0.5, COURT_Z0 + 1, RR.z1 - 1, -1],
    ];
    const levels = [F + 0.35, F + 1.15];
    const bookW = 0.32, bookH = 0.36, bookD = 0.4;
    let nBooks = 0;
    for (const [, z0, z1] of runs) nBooks += Math.floor((z1 - z0) / (bookW + 0.03)) * levels.length;
    const bookMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(bookD * 2, bookH * 2, bookW * 2).scale(0.5, 0.5, 0.5),
      new THREE.MeshBasicMaterial(),
      nBooks
    );
    const spines = [0x8c1f1f, 0x1f4d8c, 0x2f6b34, 0xb08a3a, 0x5a2b6e, 0x7a4a22, 0x1b1b1b, 0xa8452d];
    const col = new THREE.Color();
    let bi = 0;
    const r = rng(3);
    for (const [x, z0, z1, dir] of runs) {
      const len = z1 - z0;
      // static case: back panel + shelf planks
      this.solid(x - dir * 0.2, F + 1.4, (z0 + z1) / 2, 0.3, 2.8, len, 0xa07c45, 0x24170c);
      this.fixed(x - dir * 0.2, F + 1.4, (z0 + z1) / 2, 0.15, 1.4, len / 2);
      for (const y of levels) {
        // planks stop short of the book fronts so the car hits books, not wood
        this.solid(x + dir * 0.1, y - 0.05, (z0 + z1) / 2, 0.3, 0.1, len, 0xa07c45, 0x3a2410);
        this.fixed(x + dir * 0.1, y - 0.05, (z0 + z1) / 2, 0.15, 0.05, len / 2);
        for (let z = z0 + bookW / 2; z < z1 - bookW / 2 && bi < nBooks; z += bookW + 0.03) {
          const id = this.dyn(x + dir * 0.17, y + bookH / 2 + 0.01, z, bookD / 2, bookH / 2, bookW / 2, 0.5, bookMesh, bi);
          this.books.add(id);
          col.setHex(spines[Math.floor(r() * spines.length)]).multiplyScalar(0.8 + r() * 0.4);
          bookMesh.setColorAt(bi, col);
          bi++;
        }
      }
    }
    bookMesh.count = bi;
    this.group.parent!.add(bookMesh); // instances are placed in world space
    bookMesh.frustumCulled = false;

    // long oak reading tables, with green lamps riding on them
    const tables: [number, number, number][] = []; // x, z, floor
    for (let z = -44; z <= 44; z += 6.5) {
      if (Math.abs(z) < 4) continue;
      tables.push([-33.5, z, F], [-24.5, z, F]);
    }
    for (const x of [-10, 0, 10]) tables.push([x, -49, 0], [x, 49, 0]); // map division + periodicals
    const tMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(5, 0.9, 1.5), new THREE.MeshBasicMaterial({ color: 0x5b3a1c }), tables.length);
    const lMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.4, 0.45, 0.4), new THREE.MeshBasicMaterial({ color: 0x3fd47a }), tables.length * 2);
    tables.forEach(([x, z, y], i) => {
      this.dyn(x, y + 0.46, z, 2.5, 0.45, 0.75, 90, tMesh, i);
      this.dyn(x - 1.4, y + 1.15, z, 0.2, 0.22, 0.2, 2, lMesh, i * 2);
      this.dyn(x + 1.4, y + 1.15, z, 0.2, 0.22, 0.2, 2, lMesh, i * 2 + 1);
    });
    for (const m of [tMesh, lMesh]) {
      m.frustumCulled = false;
      this.group.parent!.add(m);
    }
    this.syncProps(true);
  }

  private syncProps(all = false) {
    const dirty = new Set<THREE.InstancedMesh>();
    for (const p of this.props) {
      if (!all && p.body.isSleeping()) continue;
      const t = p.body.translation(), q = p.body.rotation();
      _m.compose(_p.set(t.x, t.y, t.z), _q.set(q.x, q.y, q.z, q.w), _s);
      p.mesh.setMatrixAt(p.i, _m);
      dirty.add(p.mesh);
    }
    for (const m of dirty) m.instanceMatrix.needsUpdate = true;
  }

  // ---------- per frame ----------

  private placeMarker() {
    const g = this.lapGates[this.lapIdx];
    this.lapMarker.position.set(g.x, 4.6 * g.y, g.z);
    this.lapMarker.scale.setScalar(g.y);
    // face along the corridor
    const n = this.lapGates[(this.lapIdx + 1) % this.lapGates.length];
    this.lapMarker.rotation.set(0, Math.atan2(n.x - g.x, n.z - g.z), 0);
  }

  update(dt: number, vehicle: PlayerVehicle, crash: CrashSystem, hud: Hud, running: boolean, brake: number) {
    this.time += dt;
    this.syncProps();
    this.lapMarker.rotation.z += dt;
    this.deskPad.material.opacity = 0.45 + Math.sin(this.time * 4) * 0.25;
    this.beam.material.opacity = 0.16 + Math.sin(this.time * 2) * 0.05;
    vehicle.worldPosition(_v);
    const inside = this.contains(_v);

    if (running && inside && !this.wasInside) {
      hud.popup('NEW YORK PUBLIC LIBRARY — DMV UPSTAIRS: TAKE THE GRAND STAIRCASE');
      this.lapIdx = 0; this.lapOn = false; this.placeMarker();
    }
    this.wasInside = inside;

    // stop inside the gold circle and hold the brake to open the DMV
    const dd = Math.hypot(_v.x - this.desk.x, _v.z - this.desk.z);
    const onFloor = Math.abs(_v.y - this.desk.y) < 3;
    const inCircle = inside && onFloor && dd < PAD_R1;
    if (!inCircle && dd > PAD_R1 + 2) { this.deskArmed = true; this.deskPrompted = false; }
    const canHold = running && inCircle && this.deskArmed && !crash.totaled;
    // in the circle the brake pedal holds the car still instead of backing it out
    vehicle.holdOnBrake = canHold;
    if (canHold && !this.deskPrompted && vehicle.speed < 6) {
      this.deskPrompted = true;
      hud.popup('HOLD BRAKE — DMV LICENSE DESK');
    }
    if (canHold && brake > 0 && vehicle.speed < 1.5) this.deskHold += dt;
    else this.deskHold = Math.max(0, this.deskHold - dt * 3);
    const f = Math.min(1, this.deskHold / HOLD_T);
    this.deskFill.geometry.setDrawRange(0, Math.round(f * this.deskFill.geometry.index!.count / 6) * 6);
    this.deskFill.visible = f > 0;
    if (f >= 1) {
      this.deskArmed = false;
      this.deskHold = 0;
      vehicle.holdOnBrake = false;
      hud.popup('DMV — LICENSE DESK');
      this.onDesk?.();
    }

    if (inside && running) {
      // books on the floor count as knocked
      for (const id of this.books) {
        const b = this.props[id].body;
        if (!b.isSleeping() && b.translation().y - ORIGIN.y < DECK_Y + 0.3) {
          this.books.delete(id);
          this.knocked++;
          if (this.knocked % 25 === 0) hud.popup(`${this.knocked} BOOKS KNOCKED — SHHH!`);
        }
      }
      // lap race
      const g = this.lapGates[this.lapIdx];
      const dx = _v.x - (ORIGIN.x + g.x), dz = _v.z - (ORIGIN.z + g.z);
      if (this.lapOn) this.lapT += dt;
      if (dx * dx + dz * dz < 6 * 6) {
        if (this.lapIdx === 0) {
          if (this.lapOn) {
            const t = this.lapT;
            const rec = !this.best || t < this.best;
            if (rec) { this.best = t; localStorage.setItem('nightrun-nypl-best', String(t)); }
            hud.popup(`LIBRARY LAP ${t.toFixed(2)}s${rec ? ' — NEW BEST' : ` · BEST ${this.best.toFixed(2)}s`}`);
          } else hud.popup('LIBRARY LAP — GO!');
          this.lapOn = true; this.lapT = 0;
        }
        this.lapIdx = (this.lapIdx + 1) % this.lapGates.length;
        this.placeMarker();
      }
    }
  }

  // ---------- exterior + DMV desk ----------

  /** Beaux-Arts front on Fifth Ave: attic, portico arches, columns, lions, name frieze */
  private buildFacade() {
    const X = HX + 0.35; // outer face of the east wall
    // attic band + cornice around the whole building
    const AT = 5;
    for (const [x, z, w, d] of [[0, -HZ - 0.3, HX * 2 + 0.6, 0.6], [0, HZ + 0.3, HX * 2 + 0.6, 0.6], [-HX - 0.3, 0, 0.6, HZ * 2], [HX + 0.3, 0, 0.6, HZ * 2]] as const)
      this.solid(x, H + AT / 2, z, w, AT, d, MARBLE, 0x15100b);
    this.solid(0, H + AT + 0.3, 0, HX * 2 + 2, 0.6, HZ * 2 + 2, GOLD, 0x1c150d);
    // portico: three tall arches (the middle one is the way in) + paired columns
    for (const z of [-11, 0, 11]) {
      const r = 3.6, top = 9;
      const pts: number[] = [];
      const P = (u: number, y: number) => pts.push(X + 0.05, y, z + u);
      P(-r, 0); P(-r, top); P(r, 0); P(r, top);
      for (let k = 0; k < 16; k++) {
        const a0 = Math.PI * k / 16, a1 = Math.PI * (k + 1) / 16;
        P(-r * Math.cos(a0), top + r * Math.sin(a0)); P(-r * Math.cos(a1), top + r * Math.sin(a1));
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
      this.group.add(new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: 0xfff0c8 })));
    }
    for (const z of [-17, -15.5, -6, -4.5, 4.5, 6, 15.5, 17]) {
      const col = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.6, H, 12), new THREE.MeshBasicMaterial({ color: 0x1a140d }));
      col.position.set(X + 1.2, H / 2, z);
      col.add(new THREE.LineSegments(new THREE.EdgesGeometry(col.geometry, 30), new THREE.LineBasicMaterial({ color: MARBLE })));
      this.group.add(col);
      const b = this.world.createRigidBody(this.R.RigidBodyDesc.fixed().setTranslation(ORIGIN.x + X + 1.2, ORIGIN.y + H / 2, ORIGIN.z + z));
      this.world.createCollider(this.R.ColliderDesc.cylinder(H / 2, 0.6), b).setCollisionGroups(groups(G_BUILDING, G_ALL));
    }
    // name frieze, facing Fifth Ave
    const frieze = new THREE.Mesh(
      new THREE.PlaneGeometry(40, 3),
      new THREE.MeshBasicMaterial({ map: this.label('THE NEW YORK PUBLIC LIBRARY', 2048, 154, 96), transparent: true })
    );
    frieze.position.set(X + 0.7, H + 2.5, 0); frieze.rotation.y = Math.PI / 2;
    this.group.add(frieze);
    // DMV banner between the middle columns
    const banner = new THREE.Mesh(
      new THREE.PlaneGeometry(7.5, 2.2),
      new THREE.MeshBasicMaterial({ map: this.badgeTex('DMV DESK · 3RD FLOOR'), transparent: true, side: THREE.DoubleSide })
    );
    banner.position.set(X + 1.3, H - 1.4, 0); banner.rotation.y = Math.PI / 2;
    this.group.add(banner);
    // Patience and Fortitude on their plinths at the foot of the terrace
    for (const sz of [-1, 1]) {
      const z = sz * (DOOR + 3.5), x = HX + 9;
      this.solid(x, 1, z, 4.6, 2, 2.2, MARBLE, 0x2a2219);
      this.fixed(x, 1, z, 2.3, 1, 1.1);
      const lion = new THREE.Group();
      lion.position.set(x, 2, z);
      const body = this.solid(0, 0, 0, 3.2, 1.1, 1.2, GOLD, 0x3a2a14); lion.add(body); body.position.set(0, 0.6, 0);
      const head = this.solid(0, 0, 0, 1.1, 1.3, 1.3, GOLD, 0x3a2a14); lion.add(head); head.position.set(1.5, 1.3, 0);
      this.group.add(lion);
    }
    // gold beacon over the entrance so it reads from down Fifth Ave
    this.beam = new THREE.Mesh(
      new THREE.CylinderGeometry(2.2, 2.2, 140, 20, 1, true),
      new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.18, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending })
    );
    this.beam.position.set(HX + 4, 70, 0);
    this.group.add(this.beam);
  }

  private badgeTex(text: string) {
    return canvasTex(1024, 300, (g) => {
      g.fillStyle = '#ffc54d'; g.beginPath(); g.roundRect(8, 8, 1008, 284, 36); g.fill();
      g.fillStyle = '#1a1206'; g.font = '800 92px sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(text, 512, 154, 960);
    });
  }

  /** the license desk: a counter in the Rose Main Reading Room with a glowing stop pad */
  private buildDesk() {
    const F = DESK_ZONE.y;
    this.solid(DESK.x, F + 0.55, DESK.z, 1.2, 1.1, 3.8, GOLD, 0x3a2410);
    this.fixed(DESK.x, F + 0.55, DESK.z, 0.6, 0.55, 1.9);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.75),
      new THREE.MeshBasicMaterial({ map: this.badgeTex('DMV · LICENSE DESK'), transparent: true })
    );
    sign.position.set(-HX + 0.5, F + 4.2, 0); sign.rotation.y = Math.PI / 2;
    this.group.add(sign);
    this.deskPad = new THREE.Mesh(
      new THREE.RingGeometry(PAD_R0, PAD_R1, 48),
      new THREE.MeshBasicMaterial({ color: 0xffc54d, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false })
    );
    this.deskPad.rotation.x = -Math.PI / 2;
    this.deskPad.position.set(DESK_ZONE.x, F + 0.04, DESK_ZONE.z);
    this.group.add(this.deskPad);
    // brake-hold progress: fills the circle clockwise (draw range grows by segment)
    this.deskFill = new THREE.Mesh(
      new THREE.RingGeometry(PAD_R0 - 0.1, PAD_R1 + 0.1, 64, 1, Math.PI / 2, -Math.PI * 2),
      new THREE.MeshBasicMaterial({ color: 0xfff0c8, side: THREE.DoubleSide, depthWrite: false })
    );
    this.deskFill.rotation.x = -Math.PI / 2;
    this.deskFill.position.set(DESK_ZONE.x, F + 0.07, DESK_ZONE.z);
    this.deskFill.visible = false;
    this.group.add(this.deskFill);
    const stop = new THREE.Mesh(
      new THREE.PlaneGeometry(5, 1.4),
      new THREE.MeshBasicMaterial({ map: this.label('STOP · HOLD BRAKE', 1024, 288, 120), transparent: true, depthWrite: false })
    );
    stop.rotation.x = -Math.PI / 2; stop.rotation.z = Math.PI / 2; // reads for cars arriving from the rotunda
    stop.position.set(DESK_ZONE.x, F + 0.05, DESK_ZONE.z);
    this.group.add(stop);
  }
}
