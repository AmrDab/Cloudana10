// The flow drawing on the homepage: a line-drawn funnel of five plates with fees falling through it, beside one ruled
// row per layer. The traffic is an illustration (flow-sim.ts), never live data; the split is the real one. Colours come
// from the page's own tokens, so it follows the theme toggle. It runs only while on screen, and with
// prefers-reduced-motion it is a still drawing.
import { useEffect, useRef } from "react";
import { useReducedMotion } from "motion/react";
import { BATCH_SECONDS, createFlow, INLETS, MACHINES, SPLIT, stepFlow, type Flow as Model } from "./flow-sim";

const ROWS = [
  ["Users", "Pay a fee for jobs, sites and containers.", "Priced in US dollars"],
  ["Orchestrator", "Prices the work and picks a machine.", "No bidding"],
  ["Providers", "Only machines that are online are picked.", "Heartbeat every 15 s"],
  ["Verification", "Every job is checked. Every hosted hour is probed.", "Before anything mints"],
  ["Settlement", "Pay is batched into hourly epochs, for settlement on Base.", "Hourly epochs"],
] as const;

const ROW = 104; // px, shared with .pp-flow li (paper.css --flow-row)
const N = ROWS.length;
const DEPTH = 5;
const MONO = '500 9.5px "IBM Plex Mono", ui-monospace, monospace';
const EXIT_END = [-0.2, 0.14, 0.3]; // where each stream ends, as a fraction of the width from the centre

type Pt = [number, number];
interface Palette {
  ink: string;
  grey: string;
  wall: string;
  teal: string;
  paper: string;
  hatch: string;
}

const alpha = (hex: string, a: number) => {
  const h = hex.replace("#", "");
  return `rgba(${parseInt(h.slice(0, 2), 16)},${parseInt(h.slice(2, 4), 16)},${parseInt(h.slice(4, 6), 16)},${a})`;
};
const ease = (a: number, b: number, t: number) => a + (b - a) * (3 * t * t - 2 * t * t * t);

function draw(g: CanvasRenderingContext2D, f: Model, W: number, c: Palette, focus: number) {
  const cx = W / 2;
  const fine = W >= 300;
  const py = (i: number) => (i + 0.5) * ROW;
  const ph = (i: number) => (i === 2 ? 50 : 26);
  const phw = (i: number) => W * ((fine ? 0.44 : 0.4) - 0.055 * i); // narrower on phones, so the slant stays inside
  const hw = (y: number) => {
    if (y <= 0) return phw(0);
    if (y >= N - 1) return phw(N - 1);
    const i = Math.floor(y);
    return phw(i) + (phw(i + 1) - phw(i)) * (y - i);
  };
  const corners = (i: number): Pt[] => {
    const y = py(i), h = ph(i) / 2, a = phw(i), s = h * 0.62;
    return [[cx - a + s, y - h], [cx + a + s, y - h], [cx + a - s, y + h], [cx - a - s, y + h]];
  };
  const quad = (pts: Pt[], fill: string | null, stroke: string | null, lw = 1, dash: number[] = []) => {
    g.beginPath();
    pts.forEach((p, k) => (k ? g.lineTo(p[0], p[1]) : g.moveTo(p[0], p[1])));
    g.closePath();
    if (fill) {
      g.fillStyle = fill;
      g.fill();
    }
    if (stroke) {
      g.setLineDash(dash);
      g.strokeStyle = stroke;
      g.lineWidth = lw;
      g.stroke();
      g.setLineDash([]);
    }
  };
  const slant = (x: number, y: number, w: number, h: number, fill: string | null, stroke: string, dash: number[] = []) => {
    const s = h * 0.62;
    quad([[x - w / 2 + s, y - h / 2], [x + w / 2 + s, y - h / 2], [x + w / 2 - s, y + h / 2], [x - w / 2 - s, y + h / 2]], fill, stroke, 1, dash);
  };
  const label = (t: string, x: number, y: number, col: string) => {
    g.font = MONO;
    g.fillStyle = col;
    g.textAlign = "center";
    g.fillText(t.toUpperCase(), x, y);
  };
  const y0 = py(4) + ph(4) / 2 + DEPTH, y1 = py(5) - 4;
  const ribbon = (e: number) => {
    const tw = phw(4) * 1.15;
    let off = -tw / 2;
    for (let k = 0; k < e; k++) off += tw * SPLIT[k];
    const w = Math.max(1.5, tw * SPLIT[e]);
    return { x0: cx + off + w / 2 - 6, x1: cx + EXIT_END[e] * W, w };
  };

  g.clearRect(0, 0, W, ROW * 6);
  const C = ROWS.map((_, i) => corners(i));

  // funnel walls
  g.strokeStyle = c.wall;
  g.lineWidth = 1;
  g.beginPath();
  for (let i = 0; i < N - 1; i++) {
    g.moveTo(C[i][3][0], C[i][3][1] + DEPTH);
    g.lineTo(C[i + 1][0][0], C[i + 1][0][1]);
    g.moveTo(C[i][2][0], C[i][2][1] + DEPTH);
    g.lineTo(C[i + 1][1][0], C[i + 1][1][1]);
  }
  g.stroke();

  // the three streams, as wide as their share: teal, ink and hatched, like the split bar further down the page
  SPLIT.forEach((_, e) => {
    const r = ribbon(e);
    g.beginPath();
    for (let k = 0; k <= 24; k++) {
      const t = k / 24, x = ease(r.x0, r.x1, t) - r.w / 2, y = y0 + (y1 - y0) * t;
      if (k) g.lineTo(x, y);
      else g.moveTo(x, y);
    }
    for (let k = 24; k >= 0; k--) g.lineTo(ease(r.x0, r.x1, k / 24) + r.w / 2, y0 + ((y1 - y0) * k) / 24);
    g.closePath();
    if (e < 2) {
      g.fillStyle = e === 0 ? c.teal : c.ink;
      g.fill();
    } else {
      g.strokeStyle = c.hatch;
      g.lineWidth = 1;
      g.setLineDash([2, 2]);
      g.stroke();
      g.setLineDash([]);
    }
    if (fine) label(String(Math.round(SPLIT[e] * 100)), r.x1, y1 + 14, e === 0 ? c.teal : e === 1 ? c.ink : c.grey);
  });

  // inlets
  if (fine)
    for (const [name, u] of INLETS) {
      const x = cx + u * phw(0) + 8;
      g.strokeStyle = c.ink;
      g.lineWidth = 0.9;
      g.beginPath();
      g.moveTo(x, 20);
      g.lineTo(x, C[0][0][1]);
      g.stroke();
      label(name, x, 13, c.grey);
    }

  // plates: a thin slab each, the one in focus in teal
  for (let i = 0; i < N; i++) {
    const p = C[i], col = i === focus ? c.teal : c.ink, lw = i === focus ? 1.4 : 0.9;
    const low: Pt[] = [[p[2][0], p[2][1] + DEPTH], [p[3][0], p[3][1] + DEPTH]];
    quad([p[3], p[2], ...low], c.paper, col, lw);
    quad(p, c.paper, col, lw);
    for (const q of [...p, ...low]) {
      g.beginPath();
      g.arc(q[0], q[1], 1.6, 0, 7);
      g.fillStyle = col;
      g.fill();
    }
  }

  // orchestrator: a hairline from each assignment to the machine it picked
  for (const l of f.links) {
    g.strokeStyle = alpha(c.teal, 0.6 * (1 - l.t));
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(cx + l.u * phw(1), py(1));
    g.lineTo(cx + f.machines[l.machine].u * phw(2) + 7, py(2) - 8);
    g.stroke();
  }

  // provider machines: heartbeat above, a tally of verified work below
  const a = phw(2), cw = Math.min(24, (a * 1.52) / MACHINES - 3), chh = Math.min(13, cw * 0.62), ny = py(2) - 5;
  for (const m of f.machines) {
    const x = cx + m.u * a + 7;
    if (m.on) {
      slant(x, ny, cw, chh, m.hit > 0 ? alpha(c.teal, 0.12 + 0.88 * m.hit) : c.paper, m.hit > 0.3 ? c.teal : c.ink);
      if (m.beat % 1 < 0.25) {
        g.beginPath();
        g.arc(x + chh * 0.4, ny - chh / 2 - 5, 1.4, 0, 7);
        g.fillStyle = c.teal;
        g.fill();
      }
    } else {
      slant(x, ny, cw, chh, null, c.grey, [2, 2]);
      if (fine) label("off", x + 2, ny - chh / 2 - 4, c.grey);
    }
    if (fine) {
      g.strokeStyle = m.on ? c.ink : c.wall;
      g.lineWidth = 0.9;
      g.beginPath();
      const gap = Math.max(1.6, cw / 11);
      for (let k = 0; k < m.tally; k++) {
        g.moveTo(x - cw / 2 - 2 + k * gap, ny + chh / 2 + 5);
        g.lineTo(x - cw / 2 - 2 + k * gap, ny + chh / 2 + 10);
      }
      g.stroke();
    }
  }

  // verification: a check mark where each fee passes
  for (const k of f.ticks) {
    const x = cx + k.u * phw(3);
    g.strokeStyle = alpha(c.teal, 1 - k.t);
    g.lineWidth = 1.4;
    g.beginPath();
    g.moveTo(x + 5, py(3) - 2);
    g.lineTo(x + 8, py(3) + 2);
    g.lineTo(x + 13, py(3) - 5);
    g.stroke();
  }

  // settlement: the batch fills, then releases
  const prog = Math.min(1, (f.time - f.batchAt) / BATCH_SECONDS), s = C[4];
  g.strokeStyle = c.teal;
  g.lineWidth = 2.2;
  g.beginPath();
  g.moveTo(s[0][0], s[0][1]);
  g.lineTo(s[0][0] + (s[1][0] - s[0][0]) * prog, s[0][1]);
  g.stroke();

  // the fees themselves
  const per = Math.max(4, Math.floor((phw(4) * 1.5) / 7));
  const parkedAt = (slot: number): Pt | null => {
    const r = Math.floor(slot / per);
    return r > 2 ? null : [cx + ((slot % per) - (per - 1) / 2) * 7 + (r % 2) * 3, py(4) - 4 + r * 5];
  };
  for (const p of f.dots) {
    let at: Pt | null, col: string;
    if (p.exit >= 0) {
      const r = ribbon(p.exit);
      if (p.k < 0) {
        at = parkedAt(p.slot);
        col = c.teal;
      } else {
        at = [ease(r.x0, r.x1, p.k) + p.jitter * Math.max(0, r.w - 5), y0 + (y1 - y0) * p.k];
        col = p.exit < 2 ? c.paper : c.grey;
      }
    } else if (p.parked) {
      at = parkedAt(p.slot);
      col = c.teal;
    } else {
      at = [cx + p.u * hw(p.y), py(p.y)];
      col = p.y > 3 ? c.teal : p.y > 1 ? c.ink : c.grey;
    }
    if (!at) continue;
    g.beginPath();
    g.arc(at[0], at[1], 2.1, 0, 7);
    g.fillStyle = col;
    g.fill();
  }
}

export function Flow() {
  const reduced = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const list = useRef<HTMLOListElement>(null);

  useEffect(() => {
    const cv = canvas.current;
    const g = cv?.getContext("2d");
    if (!cv || !g) return;
    const f = createFlow();
    for (let k = 0; k < 420; k++) stepFlow(f, 0.03); // open mid-flow, not empty
    let W = 0;
    let pal: Palette;
    const theme = () => {
      const v = (n: string) => getComputedStyle(cv).getPropertyValue(n).trim();
      pal = { ink: v("--ink"), grey: v("--ink-4"), wall: v("--rule-2"), teal: v("--teal"), paper: v("--paper"), hatch: v("--hatch") };
    };
    const paint = () => {
      const focus = reduced ? -1 : Math.floor(f.time / 2.4) % N;
      draw(g, f, W, pal, focus);
      list.current?.querySelectorAll("li[data-layer]").forEach((li, i) => li.classList.toggle("is-on", i === focus));
    };
    const fit = () => {
      const d = window.devicePixelRatio || 1;
      W = cv.clientWidth;
      cv.width = Math.round(W * d);
      cv.height = Math.round(ROW * 6 * d);
      g.setTransform(d, 0, 0, d, 0, 0);
      paint();
    };
    theme();
    fit();
    const onTheme = new MutationObserver(() => {
      theme();
      paint();
    });
    onTheme.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const onSize = new ResizeObserver(fit);
    onSize.observe(cv);

    let raf = 0;
    let last = 0;
    const frame = (now: number) => {
      const dt = Math.max(0, Math.min(0.05, (now - last) / 1000));
      last = now;
      stepFlow(f, dt);
      paint();
      raf = requestAnimationFrame(frame);
    };
    // Animate only while the drawing is on screen.
    const onView = new IntersectionObserver(([e]) => {
      cancelAnimationFrame(raf);
      if (e.isIntersecting && !reduced) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    });
    onView.observe(cv);
    return () => {
      cancelAnimationFrame(raf);
      onView.disconnect();
      onSize.disconnect();
      onTheme.disconnect();
    };
  }, [reduced]);

  return (
    <div className="pp-fig">
      <canvas
        ref={canvas}
        role="img"
        aria-label="Fees enter at the top, the orchestrator assigns each to a provider machine that is online, the work is verified, and pay leaves in hourly batches: 86% to the provider, 12% to the treasury, 2% destroyed."
      />
      <ol ref={list}>
        {ROWS.map(([name, text, note], i) => (
          <li key={name} data-layer>
            <span className="pp-num">{String(i + 1).padStart(2, "0")}</span>
            <h3>{name}</h3>
            <p>{text}</p>
            <em>{note}</em>
          </li>
        ))}
        <li className="pp-flow-split">
          <div><b>86%</b><span>to the provider</span></div>
          <div><b>12%</b><span>to the treasury</span></div>
          <div><b>2%</b><span>destroyed</span></div>
        </li>
      </ol>
    </div>
  );
}
