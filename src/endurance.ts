import * as THREE from 'three';
import {
  EDGES, NODES, NODE_EDGES, EDGE_LEN, elevationAt, type TunnelPortal,
} from './city';

// "Midtown Night Loop" — the solo endurance race (docs/PRD.md P8).
// A closed loop around the edge of the map, built from the real OSM road graph:
// north up 12th/11th Ave along the Hudson, east on 40th St, south down the FDR
// along the East River, west on 23rd St back to the start. Three laps; the
// final lap cuts through the Lincoln Tunnel (warps to the Queens–Midtown mouth)
// and runs home down the east side. No pits: gas cans sit on the racing line.

export const ENDURANCE_LAPS = 3;
/** Credits per completed lap, and for the finish (once per day) — PRD §04a */
export const ENDURANCE_LAP_CREDITS = 8;
export const ENDURANCE_FINISH_CREDITS = 25;
/** checkpoint spacing along the path (m) */
const CP_SPACING = 450;
/** gas can spacing along the path (m); a full tank is ~3 km at speed */
const GAS_SPACING = 1300;

export interface EnduranceRoute {
  /** ordered checkpoints, all laps flattened */
  checkpoints: THREE.Vector3[];
  /** index of the last checkpoint of each lap */
  lapEnds: number[];
  /** checkpoint index that sends the driver down into the Lincoln Tunnel */
  tunnelEntry: number;
  /** racing line per lap, for the minimap */
  lines: THREE.Vector3[][];
  /** gas cans on the racing line */
  gas: THREE.Vector3[];
  /** lap length (m) for laps 1–2 and the tunnel lap */
  lapLength: number;
  tunnelLapLength: number;
  /** start/finish line */
  start: THREE.Vector3;
  startYaw: number;
}

/** nearest graph node to (x, z) whose roads match `re` */
function nodeNear(x: number, z: number, re: RegExp): number {
  let best = -1, bd = Infinity;
  for (let n = 0; n < NODES.length; n++) {
    if (!NODE_EDGES[n].some((ei) => re.test(EDGES[ei].name ?? ''))) continue;
    const d = (NODES[n][0] - x) ** 2 + (NODES[n][1] - z) ** 2;
    if (d < bd) { bd = d; best = n; }
  }
  return best;
}

/** off-route connectors cost this much more per metre than the leg's road */
const OFF_ROUTE = 8;

/** cheapest drivable path a -> b as a polyline (Dijkstra; the race ignores
 *  one-ways). Roads matching `prefer` cost 1x, everything else OFF_ROUTE x,
 *  so the line hugs the named road and only uses short connectors. */
function shortestPath(a: number, b: number, prefer: RegExp): [number, number][] {
  const dist = new Float64Array(NODES.length).fill(Infinity);
  const via = new Int32Array(NODES.length).fill(-1);
  const done = new Uint8Array(NODES.length);
  dist[a] = 0;
  // small graph (~1k nodes): a linear-scan Dijkstra is plenty fast at load
  for (;;) {
    let u = -1, ud = Infinity;
    for (let n = 0; n < NODES.length; n++) if (!done[n] && dist[n] < ud) { ud = dist[n]; u = n; }
    if (u < 0 || u === b) break;
    done[u] = 1;
    for (const ei of NODE_EDGES[u]) {
      const e = EDGES[ei];
      if (/Tunnel/i.test(e.name ?? '')) continue; // the bores are warp-only
      const v = e.a === u ? e.b : e.a;
      const nd = ud + EDGE_LEN[ei] * (prefer.test(e.name ?? '') ? 1 : OFF_ROUTE);
      if (nd < dist[v]) { dist[v] = nd; via[v] = ei; }
    }
  }
  // walk back from b, collecting each edge oriented in travel direction
  const segs: [number, number][][] = [];
  let n = b;
  while (n !== a && via[n] >= 0) {
    const e = EDGES[via[n]];
    const prev = e.a === n ? e.b : e.a;
    segs.push(e.a === prev ? e.pts : [...e.pts].reverse());
    n = prev;
  }
  segs.reverse();
  const pts: [number, number][] = [NODES[a]];
  for (const seg of segs) pts.push(...seg.slice(1));
  return pts;
}

const v3 = (p: [number, number]) => new THREE.Vector3(p[0], elevationAt(p[0], p[1]), p[1]);

/** chain legs: [startNode, [node, preferredRoad], [node, preferredRoad], …] */
function joinLegs(start: number, legs: [number, RegExp][]): [number, number][] {
  const out: [number, number][] = [];
  let from = start;
  for (const [to, prefer] of legs) {
    const leg = shortestPath(from, to, prefer);
    out.push(...(out.length ? leg.slice(1) : leg));
    from = to;
  }
  return out;
}

function polyLength(p: [number, number][]): number {
  let L = 0;
  for (let k = 1; k < p.length; k++) L += Math.hypot(p[k][0] - p[k - 1][0], p[k][1] - p[k - 1][1]);
  return L;
}

/** points every `step` m along a polyline (excluding s=0, including the end) */
function sample(p: [number, number][], step: number, offset = step): [number, number][] {
  const out: [number, number][] = [];
  let next = offset, acc = 0;
  for (let k = 1; k < p.length; k++) {
    const ax = p[k - 1][0], az = p[k - 1][1];
    const seg = Math.hypot(p[k][0] - ax, p[k][1] - az);
    while (next <= acc + seg && seg > 0) {
      const f = (next - acc) / seg;
      out.push([ax + (p[k][0] - ax) * f, az + (p[k][1] - az) * f]);
      next += step;
    }
    acc += seg;
  }
  return out;
}

export function buildEnduranceRoute(portals: TunnelPortal[]): EnduranceRoute {
  const ST_N = /40th Street/;
  const FDR = /FDR Drive/;
  const ST_S = /23rd Street/;

  const AVE_11 = /11th Avenue/;
  const SW = nodeNear(-1530, 545, AVE_11);
  const NW = nodeNear(-1530, -807, AVE_11);
  const NE40 = nodeNear(1213, -807, ST_N); // 40th St ends at 1st Ave
  const SE = nodeNear(1560, 545, ST_S);

  // up 11th Ave, across 40th, down the FDR, home along 23rd
  const loop = joinLegs(SW, [[NW, AVE_11], [NE40, ST_N], [SE, FDR], [SW, ST_S]]);

  // final lap: up 11th Ave, east on 40th to 9th Ave, down 9th and west on
  // W 38th straight into the Lincoln bore (never crossing the open ramp), warp
  // out of the Queens–Midtown mouth heading west on 34th, down 3rd Ave, and
  // home along 23rd St
  const lincoln = portals.find((p) => /LINCOLN/.test(p.name));
  const queens = portals.find((p) => /QUEENS/.test(p.name));
  let tunnelLap = loop;
  let entry: [number, number] | null = null;
  let exit: [number, number] | null = null;
  if (lincoln?.mouth && queens?.mouth) {
    const m = lincoln.mouth;
    const back = -(lincoln.dir ?? -1); // from the mouth, away from the bore
    entry = [m.x + back * 30, m.z];
    const AVE_9 = /9th Avenue/;
    const turn = nodeNear(-985, -807, ST_N);
    const approach = nodeNear(-985, m.z, AVE_9);
    const west = joinLegs(SW, [[NW, AVE_11], [turn, ST_N], [approach, AVE_9]]);
    // warp lands you 12 m out of the other mouth, along its exit heading
    const q = queens.mouth;
    exit = [q.x + Math.sin(queens.exitYaw) * 12, q.z + Math.cos(queens.exitYaw) * 12];
    const exitNode = nodeNear(exit[0], exit[1], /./);
    const AVE_3 = /3rd Avenue/;
    const third = nodeNear(768, exit[1], AVE_3);
    const third23 = nodeNear(768, 545, ST_S);
    const east = joinLegs(exitNode, [[third, /34th Street/], [third23, AVE_3], [SW, ST_S]]);
    tunnelLap = [...west, entry, [m.x, m.z], exit, ...east];
  }

  const checkpoints: THREE.Vector3[] = [];
  const lapEnds: number[] = [];
  let tunnelEntry = -1;
  const startPt = loop[0];
  for (let lap = 0; lap < ENDURANCE_LAPS; lap++) {
    const isTunnel = lap === ENDURANCE_LAPS - 1 && entry && exit;
    if (!isTunnel) {
      for (const p of sample(loop, CP_SPACING)) checkpoints.push(v3(p));
    } else {
      // west leg up to the approach, then the two tunnel gates, then home
      const iEntry = tunnelLap.indexOf(entry!);
      for (const p of sample(tunnelLap.slice(0, iEntry), CP_SPACING)) checkpoints.push(v3(p));
      tunnelEntry = checkpoints.length;
      checkpoints.push(v3(entry!));
      checkpoints.push(v3(exit!));
      for (const p of sample(tunnelLap.slice(iEntry + 3), CP_SPACING)) checkpoints.push(v3(p));
    }
    // every lap ends exactly on the start/finish line
    const last = checkpoints[checkpoints.length - 1];
    if (!last || Math.hypot(last.x - startPt[0], last.z - startPt[1]) > 60) checkpoints.push(v3(startPt));
    else last.copy(v3(startPt));
    lapEnds.push(checkpoints.length - 1);
  }

  // gas: on the shared loop, plus the tunnel lap's east run
  const gas: THREE.Vector3[] = sample(loop, GAS_SPACING, GAS_SPACING * 0.6).map(v3);
  if (tunnelLap !== loop && exit) {
    const iExit = tunnelLap.indexOf(exit);
    for (const p of sample(tunnelLap.slice(iExit), GAS_SPACING, 500)) {
      if (gas.every((g) => Math.hypot(g.x - p[0], g.z - p[1]) > 400)) gas.push(v3(p));
    }
  }

  const d0 = loop[0], d1 = loop[Math.min(3, loop.length - 1)];
  return {
    checkpoints,
    lapEnds,
    tunnelEntry,
    lines: [loop.map(v3), loop.map(v3), tunnelLap.map(v3)],
    gas,
    lapLength: polyLength(loop),
    tunnelLapLength: polyLength(tunnelLap),
    start: v3(d0),
    startYaw: Math.atan2(d1[0] - d0[0], d1[1] - d0[1]),
  };
}

/** road route from `from` to `to` (any streets, no tunnels), for directions */
export function routeTo(from: THREE.Vector3, to: THREE.Vector3): THREE.Vector3[] {
  const any = /(?:)/;
  const a = nodeNear(from.x, from.z, any), b = nodeNear(to.x, to.z, any);
  if (a < 0 || b < 0) return [];
  const pts = shortestPath(a, b, any).map(v3);
  pts.unshift(from.clone());
  pts.push(to.clone());
  return pts;
}
