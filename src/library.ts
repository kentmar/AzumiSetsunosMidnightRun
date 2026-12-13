import * as THREE from 'three';
import type RAPIER_API from '@dimforge/rapier3d-compat';
import { G_ALL, G_BUILDING, G_GROUND, G_TRAFFIC, G_CHASSIS, G_PART, groups } from './tuning';
import type { PlayerVehicle } from './vehicle';
import type { CrashSystem } from './crash';
import type { Hud } from './hud';
import { NYPL, POCKET, BORDER, elevationAt } from './city';

// New York Public Library — Stephen A. Schwarzman Building (Carrère & Hastings, 1911),
// as a drivable building on its real block: the west side of Fifth Ave between 40th
// and 42nd (the map border opens a pocket around it). Drive up Fifth, turn in through
// the porch between the lions, and the DMV license desk waits in the Rose Main
// Reading Room.
//
// Plan (local metres; +x = east = Fifth Ave front, -z = north = 42nd St):
// perimeter ranges around two light courts, split by a central hall (Astor Hall →
// McGraw Rotunda), with the Rose Main Reading Room along the west (Bryant Park) side.
// The real building stacks these rooms on several floors; here they share one level.
// Layout follows the building's published room arrangement; sizes are approximate.

const ORIGIN = new THREE.Vector3(NYPL.cx, 0, NYPL.cz); // y = floor, set in the constructor
const HX = NYPL.hx;   // half depth (east-west)
const HZ = NYPL.hz;   // half length (north-south)
const H = 14;    // ceiling
const DOOR = 7;  // half width of the Fifth Ave entrance
const COURT_X0 = -20, COURT_X1 = 18, COURT_Z0 = 10, COURT_Z1 = 46;
/** DMV desk: against the west wall of the Rose Main Reading Room (local) */
const DESK = { x: -36.2, z: 0 };
const DESK_ZONE = new THREE.Vector3(-31, 0, 0);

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
    this.desk.set(ORIGIN.x + DESK_ZONE.x, ORIGIN.y, ORIGIN.z + DESK_ZONE.z);
    this.group.position.copy(ORIGIN);
    scene.add(this.group);
    this.buildShell();
    this.buildArt();
    this.buildFurniture();
    this.lapMarker = new THREE.Mesh(
      new THREE.TorusGeometry(4.5, 0.18, 8, 48),
      new THREE.MeshBasicMaterial({ color: 0x5cf2ff, transparent: true, opacity: 0.85 })
    );
    this.group.add(this.lapMarker);
    // ring-corridor laps: Astor Hall → north range → reading room → south range
    for (const [x, z] of [[28, -30], [28, -50], [-29, -50], [-29, 0], [-29, 50], [28, 50], [28, 30]] as const)
      this.lapGates.push(new THREE.Vector3(x, 0, z));
    this.placeMarker();

    this.buildFacade();
    this.buildDesk();
    this.buildPocketWalls();
  }

  /** close the Fifth Ave frontage past 40th St (north + east sides of the pocket) */
  private buildPocketWalls() {
    const lx = (x: number) => x - ORIGIN.x, lz = (z: number) => z - ORIGIN.z;
    const x0 = -HX - 1, x1 = lx(POCKET.x1), zN = lz(POCKET.z0 + 1), zS = lz(BORDER.minZ - 1);
    const Hw = 18;
    // north cap: building corner across Fifth Ave to the east cap
    this.solid((x0 + x1) / 2, Hw / 2 - 3, zN, x1 - x0, Hw, 1, 0xff3a4a, 0x08040a);
    this.fixed((x0 + x1) / 2, Hw / 2 - 3, zN, (x1 - x0) / 2, Hw / 2, 0.5);
    // east cap: from the border line up to the north cap
    this.solid(x1, Hw / 2 - 3, (zN + zS) / 2, 1, Hw, zS - zN, 0xff3a4a, 0x08040a);
    this.fixed(x1, Hw / 2 - 3, (zN + zS) / 2, 0.5, Hw / 2, (zS - zN) / 2);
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

    // ceiling (dark coffers; the reading room gets its own painted sky below)
    const ceil = new THREE.Mesh(
      new THREE.PlaneGeometry(HX * 2, HZ * 2),
      new THREE.MeshBasicMaterial({ color: 0x0c0907, side: THREE.DoubleSide })
    );
    ceil.rotation.x = Math.PI / 2; ceil.position.y = H;
    this.group.add(ceil);
    const coffer = new THREE.GridHelper(HZ * 2, 36, 0x6b5530, 0x3c2f1c);
    coffer.position.y = H - 0.05;
    this.group.add(coffer);
    this.fixed(0, H + 0.5, 0, HX, 0.5, HZ);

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
    // ramp from the Fifth Ave sidewalk up to the terrace
    const roadY = elevationAt(ORIGIN.x + HX + 15, ORIGIN.z) - ORIGIN.y;
    const L = 6, ang = Math.atan2(roadY, L);
    const rb = this.world.createRigidBody(this.R.RigidBodyDesc.fixed()
      .setTranslation(ORIGIN.x + HX + 12 + L / 2, ORIGIN.y + roadY / 2 - 0.25, ORIGIN.z)
      .setRotation({ x: 0, y: 0, z: Math.sin(ang / 2), w: Math.cos(ang / 2) }));
    this.world.createCollider(this.R.ColliderDesc.cuboid(L / 2 + 0.3, 0.25, DOOR + 4).setFriction(1), rb)
      .setCollisionGroups(groups(G_GROUND, G_ALL));

    // the two light courts: solid blocks the corridors wrap around
    for (const sz of [-1, 1]) {
      const z0 = sz * COURT_Z0, z1 = sz * COURT_Z1;
      const cx = (COURT_X0 + COURT_X1) / 2, cz = (z0 + z1) / 2;
      const w = COURT_X1 - COURT_X0, d = Math.abs(z1 - z0);
      this.solid(cx, H / 2, cz, w, H, d, GOLD, 0x0f0b08);
      this.fixed(cx, H / 2, cz, w / 2, H / 2, d / 2);
      // court windows: glowing panes on the inner faces
      this.arcade(cx, cz, w, d);
    }
    // arcades of arches along the outer walls
    this.arcade(0, 0, HX * 2 - 0.1, HZ * 2 - 0.1, true);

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
    this.sign('ASTOR HALL', 37.4, 10, 0, -Math.PI / 2);
    this.sign('McGRAW ROTUNDA', COURT_X0 + 0.3, 11, 0, Math.PI / 2);
    this.sign('ROSE MAIN READING ROOM', -HX + 0.4, 11.5, 0, Math.PI / 2);
    this.sign('GOTTESMAN HALL', 37.4, 10, -30, -Math.PI / 2);
    this.sign('PERIODICALS', 0, 10, HZ - 0.4, Math.PI);
    this.sign('MAP DIVISION', 0, 10, -HZ + 0.4, 0);
  }

  private wall(x: number, z: number, w: number, d: number) {
    this.solid(x, H / 2, z, w, H, d);
    this.fixed(x, H / 2, z, w / 2, H / 2, d / 2);
  }

  /** arch outlines on the faces of a box (outer=true: the inside of the outer walls) */
  private arcade(cx: number, cz: number, w: number, d: number, outer = false) {
    const pts: number[] = [];
    const bay = 6;
    const faces: [number, number, number, number, number][] = [ // x, z, dirx, dirz, length
      [cx - w / 2, cz, 0, 1, d], [cx + w / 2, cz, 0, 1, d],
      [cx, cz - d / 2, 1, 0, w], [cx, cz + d / 2, 1, 0, w],
    ];
    const off = outer ? -0.05 : 0.05;
    for (const [fx, fz, dx, dz, len] of faces) {
      // push the line just off the face toward the corridor
      const nx = dz !== 0 ? Math.sign(fx - cx) * (outer ? -1 : 1) * Math.abs(off) : 0;
      const nz = dx !== 0 ? Math.sign(fz - cz) * (outer ? -1 : 1) * Math.abs(off) : 0;
      const n = Math.floor(len / bay);
      for (let i = 0; i < n; i++) {
        const c = -len / 2 + bay * (i + 0.5);
        const r = bay * 0.32, top = 7.5;
        const px = fx + dx * c + nx, pz = fz + dz * c + nz;
        const P = (u: number, y: number) => [px + dx * u, y, pz + dz * u];
        pts.push(...P(-r, 0.2), ...P(-r, top), ...P(r, 0.2), ...P(r, top));
        for (let k = 0; k < 12; k++) {
          const a0 = Math.PI * (k / 12), a1 = Math.PI * ((k + 1) / 12);
          pts.push(...P(-r * Math.cos(a0), top + r * Math.sin(a0)), ...P(-r * Math.cos(a1), top + r * Math.sin(a1)));
        }
        // cornice line
        pts.push(...P(-bay / 2, 11.2), ...P(bay / 2, 11.2));
      }
    }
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
      panel.position.set(-HX + rrW / 2, H - 0.15, (z0 + z1) / 2);
      this.group.add(panel);
      this.solid(-HX + rrW / 2, H - 0.3, (z0 + z1) / 2, rrW - 3, 0.3, len - 1, GOLD, 0x3b2a12);
    }
    // chandeliers
    const bulb = new THREE.MeshBasicMaterial({ color: 0xffe2a8 });
    for (let z = -40; z <= 40; z += 13.3) {
      const ch = new THREE.Group();
      ch.position.set(-HX + rrW / 2, H - 4, z);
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
    const mural = (x: number, z: number, ry: number, w: number, h: number) => {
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
      p.position.set(x, 6, z); p.rotation.y = ry;
      p.translateZ(0.12);
      this.group.add(p);
      const fr = this.solid(0, 0, 0, w + 0.6, h + 0.6, 0.15, GOLD, 0x5a3e14);
      fr.position.set(x, 6, z); fr.rotation.y = ry;
    };
    // rotunda: murals on the court walls facing the central hall
    for (const x of [-12, -2, 8]) {
      mural(x, -COURT_Z0, 0, 7, 5);
      mural(x, COURT_Z0, Math.PI, 7, 5);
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
    const rrX0 = -HX, rrX1 = COURT_X0;
    // shelving along the reading room's west wall and the court wall opposite
    const runs: [number, number, number, number][] = [ // x of shelf face, z0, z1, dir (+1 books stick out to +x)
      [rrX0 + 0.5, -HZ + 3, -2, 1], [rrX0 + 0.5, 2, HZ - 3, 1],
      [rrX1 - 0.5, -COURT_Z1, -COURT_Z0 - 1, -1], [rrX1 - 0.5, COURT_Z0 + 1, COURT_Z1, -1],
    ];
    const levels = [0.35, 1.15];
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
      this.solid(x - dir * 0.2, 1.4, (z0 + z1) / 2, 0.3, 2.8, len, 0xa07c45, 0x24170c);
      this.fixed(x - dir * 0.2, 1.4, (z0 + z1) / 2, 0.15, 1.4, len / 2);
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
    const tables: [number, number][] = [];
    for (let z = -44; z <= 44; z += 6.5) {
      if (Math.abs(z) < 4) continue;
      tables.push([-33.5, z], [-24.5, z]);
    }
    for (const x of [-10, 0, 10]) tables.push([x, -49], [x, 49]); // map division + periodicals
    const tMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(5, 0.9, 1.5), new THREE.MeshBasicMaterial({ color: 0x5b3a1c }), tables.length);
    const lMesh = new THREE.InstancedMesh(new THREE.BoxGeometry(0.4, 0.45, 0.4), new THREE.MeshBasicMaterial({ color: 0x3fd47a }), tables.length * 2);
    tables.forEach(([x, z], i) => {
      this.dyn(x, 0.46, z, 2.5, 0.45, 0.75, 90, tMesh, i);
      this.dyn(x - 1.4, 1.15, z, 0.2, 0.22, 0.2, 2, lMesh, i * 2);
      this.dyn(x + 1.4, 1.15, z, 0.2, 0.22, 0.2, 2, lMesh, i * 2 + 1);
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
    this.lapMarker.position.set(g.x, 4.6, g.z);
    // face along the corridor
    const n = this.lapGates[(this.lapIdx + 1) % this.lapGates.length];
    this.lapMarker.rotation.set(0, Math.atan2(n.x - g.x, n.z - g.z), 0);
  }

  update(dt: number, vehicle: PlayerVehicle, crash: CrashSystem, hud: Hud, running: boolean) {
    this.time += dt;
    this.syncProps();
    this.lapMarker.rotation.z += dt;
    this.deskPad.material.opacity = 0.45 + Math.sin(this.time * 4) * 0.25;
    this.beam.material.opacity = 0.16 + Math.sin(this.time * 2) * 0.05;
    vehicle.worldPosition(_v);
    const inside = this.contains(_v);

    if (running && inside && !this.wasInside) {
      hud.popup('NEW YORK PUBLIC LIBRARY — DMV DESK IN THE ROSE MAIN READING ROOM');
      this.lapIdx = 0; this.lapOn = false; this.placeMarker();
    }
    this.wasInside = inside;

    // pull up to the desk (slowly) to open the DMV
    const dd = Math.hypot(_v.x - this.desk.x, _v.z - this.desk.z);
    if (dd > 10) this.deskArmed = true;
    if (running && inside && this.deskArmed && dd < 5 && vehicle.speed < 8 && !crash.totaled) {
      this.deskArmed = false;
      hud.popup('DMV — LICENSE DESK');
      this.onDesk?.();
    }

    if (inside && running) {
      // books on the floor count as knocked
      for (const id of this.books) {
        const b = this.props[id].body;
        if (!b.isSleeping() && b.translation().y - ORIGIN.y < 0.3) {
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
      new THREE.MeshBasicMaterial({ map: this.badgeTex('DMV · LICENSE DESK INSIDE'), transparent: true, side: THREE.DoubleSide })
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
    this.solid(DESK.x, 0.55, DESK.z, 1.2, 1.1, 3.8, GOLD, 0x3a2410);
    this.fixed(DESK.x, 0.55, DESK.z, 0.6, 0.55, 1.9);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(6, 1.75),
      new THREE.MeshBasicMaterial({ map: this.badgeTex('DMV · LICENSE DESK'), transparent: true })
    );
    sign.position.set(-HX + 0.5, 4.2, 0); sign.rotation.y = Math.PI / 2;
    this.group.add(sign);
    this.deskPad = new THREE.Mesh(
      new THREE.RingGeometry(3.2, 4.2, 40),
      new THREE.MeshBasicMaterial({ color: 0xffc54d, transparent: true, opacity: 0.6, side: THREE.DoubleSide, depthWrite: false })
    );
    this.deskPad.rotation.x = -Math.PI / 2;
    this.deskPad.position.set(DESK_ZONE.x, 0.04, DESK_ZONE.z);
    this.group.add(this.deskPad);
    const stop = new THREE.Mesh(
      new THREE.PlaneGeometry(5, 1.4),
      new THREE.MeshBasicMaterial({ map: this.label('PULL UP · SIGN UP', 1024, 288, 120), transparent: true, depthWrite: false })
    );
    stop.rotation.x = -Math.PI / 2; stop.rotation.z = -Math.PI / 2;
    stop.position.set(DESK_ZONE.x, 0.05, DESK_ZONE.z);
    this.group.add(stop);
  }
}
