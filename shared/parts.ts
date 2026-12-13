// Restoration garage: the '88 Supra Turbo A starts as a rough project car and
// is rebuilt one earned part at a time (docs/PRD.md P2). Shared by the client
// (display, offline mirror) and the server (the only place awards are granted).

export interface PartDef {
  id: string;
  name: string;
  stage: 1 | 2 | 3;
  /** what it does, shown on the install banner */
  blurb: string;
  /** only the endurance finish awards it */
  enduranceOnly?: boolean;
}

export const STAGES: Record<number, string> = {
  1: 'STREET LEGAL',
  2: 'RUNNING GEAR',
  3: 'SHOW & GO',
};

/** award order for the regular track; endurance-only parts sit outside it */
export const PARTS: PartDef[] = [
  { id: 'headlights', name: 'Sealed-beam headlights', stage: 1, blurb: 'Full-strength beams. See the road ahead.' },
  { id: 'taillights', name: 'Tail lamp assembly', stage: 1, blurb: 'Brake lights that glow like they mean it.' },
  { id: 'glass', name: 'Windshield & glass', stage: 1, blurb: 'Fresh glass, no more cracks.' },
  { id: 'brakes', name: 'Big brake kit', stage: 2, blurb: '+12% stopping power.' },
  { id: 'tires', name: 'Performance tires', stage: 2, blurb: '+6% grip, front and rear.' },
  { id: 'rims', name: '5-spoke alloy wheels', stage: 2, blurb: 'Polished alloys in place of rusted steelies.' },
  { id: 'coilovers', name: 'Coilover suspension', stage: 2, blurb: 'Stiffer, flatter through the corners.' },
  { id: 'bodywork', name: 'Bodywork & paint', stage: 3, blurb: 'Rust cut out, panels straight, paint glowing.' },
  { id: 'turbo', name: '7M-GTE turbo rebuild', stage: 3, blurb: '+8% power, higher top speed.', enduranceOnly: true },
];

export const PART_BY_ID: Record<string, PartDef> = Object.fromEntries(PARTS.map((p) => [p.id, p]));
export const TOTAL_PARTS = PARTS.length;

/** arcade sets that award a part: the 1st, then every 3rd */
export function setAwardsPart(setsCleared: number): boolean {
  return setsCleared === 1 || (setsCleared > 1 && (setsCleared - 1) % 3 === 0);
}

/** sets still to clear before the next set award */
export function setsUntilPart(setsCleared: number): number {
  if (setsCleared < 1) return 1 - setsCleared;
  return 3 - ((setsCleared - 1) % 3);
}

/** next regular part not yet owned */
export function nextRegularPart(owned: Iterable<string>): PartDef | null {
  const have = new Set(owned);
  return PARTS.find((p) => !p.enduranceOnly && !have.has(p.id)) ?? null;
}

/**
 * The part (if any) an accepted earn event awards.
 * `setsCleared` is the arcade set count INCLUDING this event.
 */
export function partForEvent(kind: string, owned: Iterable<string>, setsCleared: number): PartDef | null {
  const have = new Set(owned);
  if (kind === 'endurance_finish') {
    if (!have.has('turbo')) return PART_BY_ID.turbo;
    return nextRegularPart(have);
  }
  if (kind === 'daily_first') return nextRegularPart(have);
  if (kind === 'sprint_set' && setAwardsPart(setsCleared)) return nextRegularPart(have);
  return null;
}

/** handling multipliers from installed parts (applied on top of TUNING) */
export function garageMods(owned: Iterable<string>) {
  const have = new Set(owned);
  return {
    power: have.has('turbo') ? 1.08 : 1,
    maxSpeed: have.has('turbo') ? 2.5 : 0, // m/s added
    brake: have.has('brakes') ? 1.12 : 1,
    grip: have.has('tires') ? 1.06 : 1,
    stiffness: have.has('coilovers') ? 1.1 : 1,
  };
}
