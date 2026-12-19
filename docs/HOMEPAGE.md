# Homepage — "Paper" (October 2026)

Owner-approved concept A (2026-10-09), replacing the globe/universe homepage (PRs #9–#11). The owner picked it from
four rendered concepts after rejecting the globe as "cheap". Visual changes start as rendered concepts the owner
approves before anything is built (tasks/lessons.md).

**Look:** light paper (`#F3F1EC`), ink (`#141414`), one accent (deep teal `#0E7C6E`).
- Headings use Instrument Serif, with italic teal for the second line.
- Body text is Inter; labels are IBM Plex Mono in uppercase.
- Hairline rules, no cards and no glow.
- The page is scoped under `.pp` (`client/src/pages/home/paper/paper.css`); the rest of the site stays dark.

**Sections:**
1. Hero (headline, two buttons, dotted world map) and live numbers `#network`.
2. How a job works `#how`.
3. The flow `#flow`: a line-drawn funnel of five layers (users, orchestrator, providers, verification, settlement)
   with fees falling through it and leaving split 86 / 12 / 2 (`paper/Flow.tsx`, rules in `paper/flow-sim.ts`).
4. Three ways in: `#run`, `#provide`, `#verify`.
5. CLD split `#cld`.
6. Security `#security`.
7. Waitlist `#waitlist`.

The old anchors still resolve: `#services` → run, `#pays` → cld, `#status` → network (`paper/anchors.ts`).

**Facts only:**
- Copy is taken from the previous homepage content.
- Numbers come from `useNetwork()`: nodes online, jobs verified and CLD minted. They show "—" until loaded, and the page
  says so when the orchestrator is offline.
- The flow drawing is an illustration and says so under it: its traffic is simulated, and it shows no counters. What
  it does hold to: only an online machine is picked, work on its way to a machine that drops is assigned again, pay
  leaves settlement in batches, and the three streams are as wide as the 86 / 12 / 2 split (`flow-sim.test.ts`).
- The map is decorative. Its dots are land and population texture, and its arcs link well-known cities. Neither
  is a claim about where nodes run (`scripts/home/build-map.py` regenerates `paper/map.json`).

**Motion:**
- Lenis smooth scroll runs on this page only. Section links scroll with it.
- Light travels along the map arcs and the city dots pulse.
- The flow drawing animates on a canvas, only while it is on screen.
- Sections fade in once.
- The header hides while scrolling down.
- With `prefers-reduced-motion`: native scroll and no animations; the flow is a still drawing.
