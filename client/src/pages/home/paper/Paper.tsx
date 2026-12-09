// The homepage, "Paper" (concept A, approved 2026-10-09): a light editorial page with a dotted world map, the job
// loop, three ways in, the CLD split, security and the waitlist. Positioning (docs/POSITIONING.md, concept A picked
// 2026-12-09): a distributed workload orchestrator — the hardware, layers (now / next / vision) and use cases sections. Copy comes from the old homepage graph; the numbers
// are live from the orchestrator. Smooth scroll via Lenis (off with reduced motion). docs/HOMEPAGE.md.
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import Lenis from "lenis";
import "lenis/dist/lenis.css";
import { useReducedMotion } from "motion/react";
import { openWaitlist } from "@/components/waitlist";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { useNetwork } from "@/hooks/useNetwork";
import { cld, int } from "@/lib/cld";
import { useHideOnScroll } from "../nav";
import { Reveal } from "../parts";
import { sectionFor } from "./anchors";
import { WorldMap } from "./WorldMap";
import "./paper.css";

const PAPER = "#F3F1EC";

const NAV = [
  { label: "Layers", href: "#layers" },
  { label: "Use cases", href: "#uses" },
  { label: "Run", href: "#run" },
  { label: "Provide", href: "#provide" },
  { label: "Litepaper", href: "/litepaper.html" },
];

/** Every node is different; each proves what it can run (docs/POSITIONING.md "Heterogeneous by design"). */
const HARDWARE = [
  { kind: "Home office", name: "Ryzen 7 VM · 6 threads · 12 GB", where: "A Windows PC, Hyper-V" },
  { kind: "Rack", name: "Dell R440 · 32 threads · 32 GB", where: "Bare metal, Ubuntu" },
  { kind: "Gaming rig", name: "RTX 4090 · 24 GB VRAM", where: "Idle evenings" },
];

/** The layers, now / next / vision. Every "now" is live on testnet; the rest is marked as such. */
const LAYERS: [name: string, now: string, next: string, vision: string][] = [
  ["Products", "Machines · containers · sites · AI endpoints · compute jobs", "Coder workspaces · Terraform · regions", "Anything a cloud runs, by the second"],
  ["Access", "Console · CLI · API · HTTPS and SSH through the relay", "Custom domains", "Private networks between workloads"],
  ["Orchestration", "Capability placement · trust tiers · failover · resume", "Regions · autostop · rolling updates", "Site clusters · multi-node jobs"],
  ["Isolation", "gVisor sandbox · encrypted volumes · outbound blocks", "Exit gateways: tenant traffic off home IPs", "Confidential tier: encrypted memory"],
  ["Verification", "Proof of useful work · sampled re-runs · probes", "Independent verifiers", "Verification anyone can run"],
  ["Hardware", "Home PCs · Linux servers · 86% to providers", "Data-center fleets · GPU fleets", "Every idle machine on Earth"],
  ["Settlement", "Ledger · burn and mint · 86 / 12 / 2", "Settlement contract on Base", "Mainnet CLD · on-chain claims"],
];

const USES = [
  ["Dev machines & CI", "A Linux box in seconds. Stop it, start it again, disk intact."],
  ["AI inference", "Your model behind an HTTPS endpoint, replicas included. Your weights stay yours."],
  ["Batch & research", "Matrix and model jobs, checked before anyone is paid."],
  ["Web apps & sites", "Containers and static sites on cloudana.run. No servers to babysit."],
  ["Cloud dev environments", "Coder workspaces on Cloudana capacity. Next."],
  ["Idle hardware", "Data centers and home providers keep 86% of fees, without opening a port."],
];

const STEPS = [
  ["Submit", "Send a job or deploy a container."],
  ["Assign", "The orchestrator picks the hardware. No bidding."],
  ["Run", "A provider node does the work."],
  ["Prove", "A matrix job returns its own transcript; a container is probed."],
  ["Verify", "Checked before anything mints."],
  ["Mint", "The fee is burned; 86% is minted to the provider."],
];

const DOORS = [
  { id: "run", title: "Run", text: "Submit work. The network picks the hardware and returns the result with its proof.", cta: "Run a job", href: "/control/run" },
  { id: "provide", title: "Provide", text: "One command. Your PC or your racks. Paid for verified work.", cta: "Start providing", href: "/control/provide" },
  { id: "verify", title: "Verify", text: "Your browser re-checks finished work. No install, no wallet.", cta: "Verify in your browser", href: "/control/verify" },
];

const FOOTER = [
  { label: "Litepaper", href: "/litepaper.html" },
  { label: "Lab", href: "/lab" },
  { label: "Docs", href: "/control/docs" },
  { label: "Terms", href: "/terms.html" },
  { label: "Privacy", href: "/privacy.html" },
];

/** The Cloudana mark in one ink colour (the gradient mark is drawn for dark backgrounds). */
function Mark() {
  return (
    <svg viewBox="4 3 24 24" className="pp-mark" aria-hidden="true">
      <g fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <path d="M19 14.5H10a4.75 4.75 0 0 0 0 9.5h7" />
        <path d="M13.5 19.5H22a4.5 4.5 0 0 0 .6-8.96A6.5 6.5 0 0 0 10.2 12" />
      </g>
      <circle cx="19" cy="14.5" r="2" fill={PAPER} stroke="currentColor" strokeWidth="1.6" />
      <circle cx="13.5" cy="19.5" r="2" fill={PAPER} stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function Brand() {
  return (
    <a href="/" className="pp-brand" aria-label="Cloudana home">
      <Mark />
      Cloudana
    </a>
  );
}

/** Smooth scrolling for the homepage only; returns a scroll-to-section function (instant with reduced motion). */
function useSectionScroll() {
  const reduced = useReducedMotion();
  const lenis = useRef<Lenis | null>(null);
  useEffect(() => {
    if (reduced) return;
    const l = new Lenis({ autoRaf: true });
    lenis.current = l;
    return () => {
      l.destroy();
      lenis.current = null;
    };
  }, [reduced]);
  return useCallback((id: string, immediate = false) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (lenis.current) lenis.current.scrollTo(el, { offset: -16, immediate });
    else el.scrollIntoView();
    history.replaceState(null, "", `${location.pathname}${location.search}#${id}`);
  }, []);
}

export function Paper() {
  const go = useSectionScroll();
  const [menu, setMenu] = useState(false);
  const hidden = useHideOnScroll() && !menu;
  const { data, offline } = useNetwork();

  // Paper behind the page too (overscroll, the strip under the sheet on phones); restored on leave.
  useEffect(() => {
    const html = document.documentElement;
    const prev = html.style.backgroundColor;
    html.style.backgroundColor = PAPER;
    return () => {
      html.style.backgroundColor = prev;
    };
  }, []);

  // Deep links (/#cld, and the old /#services /#pays /#status the lab still uses) land on their section.
  useEffect(() => {
    const id = sectionFor(location.hash);
    if (!id) return;
    const t = window.setTimeout(() => go(id, true), 50);
    return () => window.clearTimeout(t);
  }, [go]);

  const jump = (e: MouseEvent<HTMLAnchorElement>) => {
    const id = sectionFor(e.currentTarget.getAttribute("href") ?? "");
    if (!id) return;
    e.preventDefault();
    setMenu(false);
    go(id);
  };
  const link = (l: { label: string; href: string }) => (
    <a key={l.href} href={l.href} onClick={l.href.startsWith("#") ? jump : undefined}>
      {l.label}
    </a>
  );

  const value = (v: number | undefined) => (data ? int(v) : "—");
  const minted = data ? cld(data.mintedUcld).replace(/ CLD$/, "") : "—";

  return (
    <div className="pp">
      <header className={`pp-header${hidden ? " is-hidden" : ""}`}>
        <Brand />
        <nav aria-label="Primary" className="pp-nav">
          {NAV.map(link)}
        </nav>
        <div className="pp-cta">
          <a href="/control" className="pp-btn ghost">Open console</a>
          <button type="button" onClick={() => openWaitlist()} className="pp-btn solid">Join the waitlist</button>
        </div>
        <button type="button" className="pp-menu" onClick={() => setMenu(true)}>Menu</button>
      </header>
      <Sheet open={menu} onOpenChange={setMenu}>
        <SheetContent side="right" className="pp-sheet w-72">
          <SheetTitle className="sr-only">Menu</SheetTitle>
          <SheetDescription className="sr-only">Site sections</SheetDescription>
          <nav className="pp-sheet-links">
            {NAV.map(link)}
            <a href="/control">Open console</a>
          </nav>
        </SheetContent>
      </Sheet>

      <main>
        <section className="pp-hero">
          <div className="pp-copy">
            <p className="pp-eyebrow">Distributed workload orchestrator · Base Sepolia testnet</p>
            <h1>
              One cloud,
              <br />
              <em>made of everyone's machines.</em>
            </h1>
            <p className="pp-lede">
              Home PCs, gaming GPUs and data-center racks become one cloud. Cloudana puts every workload on the machine that
              fits it: sandboxed, encrypted, checked.
            </p>
            <div className="pp-btns">
              <a href="/control" className="pp-btn solid">Open the console</a>
              <a href="/control/provide" className="pp-btn ghost">Bring your hardware</a>
            </div>
          </div>
          <div className="pp-map">
            <WorldMap />
          </div>
          <div id="network" className="pp-stats">
            <div><b>{value(data?.nodesOnline)}</b><span>nodes online</span></div>
            <div><b>{value(data?.jobsDone)}</b><span>jobs verified</span></div>
            {/* The ledger total is minted on-chain only once an epoch has been settled; until then say what it is. */}
            <div><b>{minted}</b><span>{data?.lastSettledEpochAt ? "CLD minted · testnet" : "CLD earned · awaiting on-chain settlement"}</span></div>
            <p>{offline ? "Orchestrator offline. Numbers return when it does." : "Live from the orchestrator. Zero is zero."}</p>
          </div>
        </section>

        <section id="hardware" className="pp-hw">
          <Reveal>
            <p className="pp-eyebrow">Heterogeneous by design</p>
            <h2>
              Any machine is a node.
              <br />
              <em>None of them are the same.</em>
            </h2>
          </Reveal>
          <div className="pp-hw-row">
            {HARDWARE.map((h, i) => (
              <Reveal key={h.kind} delay={i * 0.05}>
                <article>
                  <span className="pp-eyebrow">{h.kind}</span>
                  <h3>{h.name}</h3>
                  <p>{h.where}</p>
                </article>
              </Reveal>
            ))}
          </div>
          <p className="pp-hw-arrow" aria-hidden="true">↓</p>
          <p className="pp-hw-note">Same agent · proves what it can run at boot · announces it</p>
          <div className="pp-hw-orch">
            <h3>One orchestrator</h3>
            <p>It asks “which node can run this, safely, at the trust level you chose?” Never “which server?”</p>
          </div>
        </section>

        <section id="layers" className="pp-layers">
          <Reveal>
            <p className="pp-eyebrow">The layers · now, next, vision</p>
            <h2>
              Seven layers.
              <br />
              <em>One orchestrator.</em>
            </h2>
          </Reveal>
          <ol>
            {LAYERS.map(([name, now, next, vision], i) => (
              <li key={name}>
                <div className="pp-layer-name">
                  <span>{String(i + 1).padStart(2, "0")}</span>
                  <h3>{name}</h3>
                </div>
                <div><span className="pp-chip now">Now</span><p>{now}</p></div>
                <div><span className="pp-chip next">Next</span><p>{next}</p></div>
                <div><span className="pp-chip vision">Vision</span><p>{vision}</p></div>
              </li>
            ))}
          </ol>
        </section>

        <section id="uses" className="pp-uses">
          <Reveal>
            <p className="pp-eyebrow">Use cases</p>
            <h2>What runs on Cloudana.</h2>
          </Reveal>
          <div className="pp-uses-grid">
            {USES.map(([title, text]) => (
              <article key={title}>
                <h3>{title}</h3>
                <p>{text}</p>
              </article>
            ))}
          </div>
        </section>

        <section id="how" className="pp-loop">
          <Reveal>
            <p className="pp-eyebrow">How a job works</p>
            <h2>
              Assigned, not auctioned.
              <br />
              <em>Checked, then paid.</em>
            </h2>
          </Reveal>
          <ol>
            {STEPS.map(([title, text], i) => (
              <li key={title}>
                <Reveal delay={i * 0.04}>
                  <span className="pp-num">{String(i + 1).padStart(2, "0")}</span>
                  <h3>{title}</h3>
                  <p>{text}</p>
                </Reveal>
              </li>
            ))}
          </ol>
        </section>

        <section className="pp-doors">
          <p className="pp-eyebrow">Three ways in</p>
          <div className="pp-grid">
            {DOORS.map((d, i) => (
              <article key={d.id} id={d.id}>
                <Reveal delay={i * 0.06}>
                  <span className="pp-eyebrow">{String(i + 1).padStart(2, "0")}</span>
                  <h3>{d.title}</h3>
                  <p>{d.text}</p>
                  <a href={d.href}>{d.cta} →</a>
                </Reveal>
              </article>
            ))}
          </div>
        </section>

        <section id="cld" className="pp-cld">
          <Reveal>
            <p className="pp-eyebrow">CLD</p>
            <h2>
              Only verified work
              <br />
              <em>mints CLD.</em>
            </h2>
            <p className="pp-body">
              Prices are in US dollars. You pay in CLD at the rate on your quote. The fee is burned; CLD is minted for the
              verified job and settled on Base in batches once the testnet contract is deployed. Nothing about CLD is a
              promise of price or return.
            </p>
          </Reveal>
          <Reveal delay={0.08} className="pp-split">
            <div className="pp-bar" role="img" aria-label="Of the CLD minted per verified job: 86% to the provider, 12% to the treasury, 2% destroyed">
              <i style={{ flex: 86 }} />
              <i style={{ flex: 12 }} />
              <i style={{ flex: 2 }} />
            </div>
            <dl>
              <div><dt>86%</dt><dd>to the provider</dd></div>
              <div><dt>12%</dt><dd>to the treasury</dd></div>
              <div><dt>2%</dt><dd>destroyed</dd></div>
            </dl>
            <p className="pp-eyebrow pp-note">Hourly epochs on testnet · Merkle root on Base · veto window</p>
          </Reveal>
        </section>

        <section id="security" className="pp-quote">
          <Reveal>
            <p>Every message signed. Every job checked, every site probed. Secrets encrypted so only the node that runs them can read them.</p>
            <a href="/control/docs#security">What is live, building, planned →</a>
          </Reveal>
        </section>

        <section id="waitlist" className="pp-close">
          <h2>
            Start with
            <br />
            <em>the waitlist.</em>
          </h2>
          <div className="pp-btns">
            <button type="button" onClick={() => openWaitlist()} className="pp-btn solid">Join the waitlist</button>
            <a href="/control" className="pp-btn ghost">Open console</a>
          </div>
        </section>
      </main>

      <footer className="pp-footer">
        <Brand />
        <nav aria-label="Footer">{FOOTER.map(link)}</nav>
        <p className="pp-eyebrow">Base Sepolia testnet</p>
      </footer>
    </div>
  );
}
