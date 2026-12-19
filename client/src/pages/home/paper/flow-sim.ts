// The model behind the homepage's flow drawing (Flow.tsx): fees fall through five layers (users, orchestrator,
// providers, verification, settlement) and leave split 86 / 12 / 2. Illustrative traffic, real rules: only a machine
// that is online is picked, work in transit to a machine that drops is re-assigned, pay leaves settlement in batches.
// Pure and seedable so the rules are tested (flow-sim.test.ts); positions are in layer units, the renderer scales them.

export const LAYERS = ["users", "orchestrator", "providers", "verification", "settlement"] as const;
export const MACHINES = 7;
/** Seconds one settlement batch takes to fill in the drawing (an hourly epoch on the network). */
export const BATCH_SECONDS = 7;
/** The fee split: provider, treasury, destroyed. */
export const SPLIT = [0.86, 0.12, 0.02] as const;
/** Where fees enter, as a fraction of the funnel's half-width. */
export const INLETS = [
  ["Jobs", -0.55],
  ["Sites", 0],
  ["Containers", 0.55],
] as const;

export type Exit = 0 | 1 | 2;

export interface Dot {
  /** Horizontal position, −1…1 of the funnel's half-width at this height. */
  u: number;
  /** Height in layers: 0 is the users plate, 4 the settlement plate. */
  y: number;
  speed: number;
  /** Seconds left at the machine doing the work. */
  wait: number;
  /** Index of the assigned machine, −1 before the orchestrator. */
  machine: number;
  fromU: number;
  fromY: number;
  parked: boolean;
  slot: number;
  /** Which exit stream the dot left by, −1 until its batch is released. */
  exit: Exit | -1;
  /** Progress along the exit stream, 0…1 (negative: waiting its turn in the batch). */
  k: number;
  jitter: number;
}

export interface Machine {
  u: number;
  on: boolean;
  backAt: number;
  /** 1 when work lands, decays to 0. */
  hit: number;
  /** Verified work, shown as tally marks (wraps at 11). */
  tally: number;
  beat: number;
}

export interface Flow {
  time: number;
  dots: Dot[];
  machines: Machine[];
  /** Orchestrator → machine assignment lines, fading. */
  links: { u: number; machine: number; t: number }[];
  /** Check marks on the verification plate, fading. */
  ticks: { u: number; t: number }[];
  batch: number;
  batchAt: number;
  nextDropAt: number;
  /** Dots that left by each exit since the start. */
  exits: [number, number, number];
}

/** Which stream a fee leaves by, for a uniform draw r in [0, 1). */
export function exitFor(r: number): Exit {
  return r < SPLIT[0] ? 0 : r < SPLIT[0] + SPLIT[1] ? 1 : 2;
}

export function createFlow(rng: () => number = Math.random): Flow {
  return {
    time: 0,
    dots: [],
    machines: Array.from({ length: MACHINES }, (_, i) => ({
      u: ((i - (MACHINES - 1) / 2) / ((MACHINES - 1) / 2)) * 0.76,
      on: true,
      backAt: 0,
      hit: 0,
      tally: Math.floor(rng() * 7),
      beat: rng(),
    })),
    links: [],
    ticks: [],
    batch: 0,
    batchAt: 0,
    nextDropAt: 4,
    exits: [0, 0, 0],
  };
}

function pickOnline(f: Flow, rng: () => number): number {
  const up = f.machines.map((m, i) => (m.on ? i : -1)).filter((i) => i >= 0);
  return up[Math.floor(rng() * up.length)];
}

/** Advance the model by dt seconds. */
export function stepFlow(f: Flow, dt: number, rng: () => number = Math.random): void {
  f.time += dt;
  if (rng() < dt * 4.2) {
    const inlet = INLETS[Math.floor(rng() * INLETS.length)];
    f.dots.push({ u: inlet[1] + (rng() - 0.5) * 0.3, y: -0.3, speed: 0.54 + rng() * 0.13, wait: 0, machine: -1, fromU: 0, fromY: 0, parked: false, slot: 0, exit: -1, k: 0, jitter: rng() - 0.5 });
  }
  // One machine at a time drops off for a while; the rest carry on.
  if (f.time > f.nextDropAt && f.machines.every((m) => m.on)) {
    const m = f.machines[pickOnline(f, rng)];
    m.on = false;
    m.backAt = f.time + 6;
    f.nextDropAt = f.time + 10;
  }
  for (const m of f.machines) {
    if (!m.on && f.time > m.backAt) m.on = true;
    m.hit = Math.max(0, m.hit - dt * 1.4);
    if (m.on) m.beat += dt * 0.9;
  }
  f.links = f.links.filter((l) => (l.t += dt * 1.6) < 1);
  f.ticks = f.ticks.filter((k) => (k.t += dt * 1.1) < 1);

  const release = f.time - f.batchAt >= BATCH_SECONDS;
  if (release) {
    f.batchAt = f.time;
    f.batch++;
  }
  let slot = 0;
  for (const p of f.dots) {
    if (p.parked) {
      if (!release) {
        p.slot = slot++;
        continue;
      }
      p.parked = false;
      p.exit = exitFor(rng());
      p.k = -rng() * 0.35;
    }
    if (p.exit >= 0) {
      p.k += dt * 0.75;
      continue;
    }
    if (p.wait > 0) {
      p.wait -= dt;
      continue;
    }
    const before = p.y;
    p.y += p.speed * dt;
    const assign = () => {
      p.machine = pickOnline(f, rng);
      p.fromU = p.u;
      p.fromY = Math.min(p.y, 1.95);
      f.links.push({ u: p.u, machine: p.machine, t: 0 });
    };
    if (p.machine < 0 && p.y > 1) assign();
    // Work on its way to a machine that went offline is assigned again, to one that is up.
    if (p.machine >= 0 && before < 2 && !f.machines[p.machine].on) assign();
    if (p.machine >= 0 && before < 2) {
      const m = f.machines[p.machine];
      if (p.y >= 2) {
        p.y = 2;
        p.u = m.u;
        p.wait = 0.6;
        m.hit = 1;
      } else {
        p.u = p.fromU + (m.u - p.fromU) * Math.min(1, (p.y - p.fromY) / (2 - p.fromY));
      }
    }
    if (before < 3 && p.y >= 3) {
      f.ticks.push({ u: p.u, t: 0 });
      const m = f.machines[p.machine];
      m.tally = (m.tally + 1) % 11;
    }
    if (p.y >= 4) {
      p.y = 4;
      p.parked = true;
    }
  }
  f.dots = f.dots.filter((p) => {
    if (p.exit >= 0 && p.k >= 1) {
      f.exits[p.exit as Exit]++;
      return false;
    }
    return true;
  });
}
