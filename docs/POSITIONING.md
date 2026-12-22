# Positioning — what Cloudana is (owner decision 2026-12-08)

The source for the site, the console, the litepaper and every pitch. Earlier copy called Cloudana a "decentralized
datacenter"; both words were wrong. **Distributed**, not decentralized: one orchestrator runs the network today.
**Workload orchestration layer**, not datacenter: Cloudana owns no hardware, it places work on hardware other people own.

## The line

> **Cloudana is a workload orchestration layer for distributed data infrastructures.**

The homepage headline stays "The proof is the work." (owner, 2026-12-09: keep the original site; change only
"decentralized" to "distributed").

**The frame: "the open cloud"** (owner, 2026-12-12). Short name for the category, always next to "Cloudana" ("Cloudana,
the open cloud"), never as a product name: Google Cloud and OpenStack have both used the phrase. "Open" means four
things that are true today, and copy says them instead of leaving "open" vague:
open code (Apache-2.0, public repo), open supply (anyone can provide, home PC to rack), open workloads (any public image,
your own models), open pricing (public USD prices, the 86/12/2 split in the contract, work proven on-chain).
Not open, and said plainly when asked: data-center workloads go only to verified fleets (trust tiers), and one
orchestrator runs the network today.

Say: distributed, orchestration layer, any hardware, verified, encrypted, sandboxed, no open ports.
Don't say: decentralized (until control is), datacenter (as our category), "AI cloud" (users bring their own models;
Cloudana never runs, picks or brands one), anything about CLD's price or returns.

## Heterogeneous by design

A homogeneous cluster needs identical servers on one network. Cloudana is built for the opposite: a Ryzen VM in a home
office, a Dell R440 in a rack and an RTX 4090 gaming PC are all first-class nodes. Each node runs the same agent, proves
what it can do at boot (sandbox, disk quotas, encryption, outbound blocks, GPUs) and announces those capabilities.
The orchestrator never asks "which server?" — it asks "which node can run this, safely, at the trust level the user
chose?" and places the whole workload there. Users pick a size and a price in dollars; the hardware underneath can be
anything.

## The layers

| Layer | What it does | Now (testnet) | Next | Vision |
|---|---|---|---|---|
| **Products** | What users run | Machines (Ubuntu over SSH, encrypted /root, stop & start again), containers and web apps, static sites, AI endpoints (your own model, replicas behind one URL), verified compute jobs | Coder workspaces, Terraform provider, regions | Anything a cloud runs, priced per second |
| **Access** | How users and visitors reach work | Console, CLI, API keys; HTTPS on `<id>.cloudana.run`, SSH and WebSockets through the relay | Custom domains | Private networks between a tenant's workloads |
| **Orchestration** | Where each workload runs | Capability-based placement, trust tiers (verified fleets), re-queue on failure, signed instructions | Regions, autostop/autostart, rolling updates | Site clusters: replicated volumes, multi-node jobs |
| **Isolation & privacy** | Protects provider and tenant from each other | gVisor sandbox, encrypted volumes, outbound blocks (LAN, metadata, mail), no inbound ports | Exit gateways: tenant traffic leaves from data-center IPs, never a home IP | Confidential tier: hardware-encrypted memory |
| **Connectivity** | Links nodes to the world | One outbound connection per node to the relay on Cloudflare's edge | Per-GB metering | — |
| **Verification** | Checks the work and the hardware | Proof of useful work for compute jobs, sampled re-execution, health probes, heartbeat uptime | Independent verifiers | Verification anyone can run |
| **Hardware** | The capacity | Home PCs and VMs, any Linux server; providers keep 86 % of fees | Data-center fleets, real GPU fleets, Windows/Mac provider VM | Every idle machine, from a gaming PC to a full rack |
| **Settlement** | Who gets paid | Off-chain ledger, burn and mint per job, 86 / 12 / 2, settlement contract on Base (testnet, hourly) | Audited contract on Base mainnet | Mainnet CLD, on-chain claims |

## Use cases

- **Developer machines and CI runners** — a Linux box in seconds, stopped when idle, started again with its disk.
- **AI inference** — bring your model, get an HTTPS endpoint with replicas; your prompts, your weights.
- **Batch and research compute** — matrix and model jobs, checked before they are paid.
- **Web apps and sites** — containers and static sites on `cloudana.run`, no servers to manage.
- **Cloud dev environments** — Coder workspaces on Cloudana capacity (next).
- **Data centers and home providers** — earn on idle hardware without opening a port.

## Bold, and true

Every claim on the site must be true today or marked "next" / "vision". Today the network is small and on testnet;
the architecture is not. Write like the vision is inevitable and the status is honest.
