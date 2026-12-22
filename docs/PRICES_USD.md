# Dollar price table

Status: **approved by the owner 2026-10-13; live in the API** (env.ts defaults, `GET /v1/network` → `prices`) · proposed 2026-10-12.
**Revision of 2026-12-11 live in the API** (vCPU, RAM and container disk; see "December 2026 revision" below; env.ts defaults). Follows the approved decision to quote in US dollars and
settle in CLD ([TOKENOMICS_USD_PRICING.md](TOKENOMICS_USD_PRICING.md)); testnet reference rate **$0.10 per CLD**.
Every price is what the user pays per hour; the provider is minted 86 % of it, the treasury 12 %, 2 % is destroyed
(fee split since 2026-12-01; was 95 / 3 / 2).

## Two rules
1. **A GPU-hour costs about the same whether it is rented or used for proven compute jobs.** The compute price
   (14,000 nCLD per tera-MAC = 1,400 nano-dollars per tera-MAC) makes an H100-hour of matrix work about $2.02. Rental
   prices sit near that line, so a provider has no reason to prefer one kind of work over the other.
2. **At or under the community GPU clouds, far under the hyperscalers.** Market figures checked 2026-10-12 (sources
   below).

## The table

| Resource | Before 2026-10-13, at $0.10/CLD | Live (`GET /v1/network`) | Market reference |
|---|---|---|---|
| Compute job | 1,400 n$/TMAC + $0.0001/job | **unchanged** as the starting quote (live value: `GET /v1/network` `priceNusdPerTmac`) | — |
| Static site | $0.000005/h | **$0.0014/h** (≈ $1/month) | one free site per verified identity stays |
| vCPU | $0.00002/h | **$0.007/h** (was $0.010 until the 2026-12 revision) | Fargate $0.0405, Fargate Spot $0.0124 |
| RAM | $0.00001/GB-h | **$0.002/GB-h** (was $0.0012) | Fargate $0.0044 |
| Container disk | $0.000002/GB-h | **$0.00005/GB-h** (≈ $0.04/GB-month; was $0.0001) | Fargate $0.000111 |
| Volume (workstations and containers) | $0.0000002/GB-h | **$0.0001/GB-h** | EBS gp3 ≈ $0.00011 |
| GPU, standard (under 40 GB) | $0.0002/h | **$0.30/h** | RTX 4090 $0.34–0.50 on demand; 3090 $0.12–0.22 |
| GPU, large (40–80 GB, A100, L40S, A6000) | $0.0006/h | **$1.20/h** | A100 80 GB $1.39–1.59 |
| GPU, H100-class (H100, H200, B200, GH200) | $0.0006/h | **$2.00/h** | H100 $1.15–3.49, Akash $2.72, AWS P5 $6.88 |
| Interruptible discount | 50 % | **50 %** | spot is roughly half |
| Minimum per deployment | $0.000005/h | **$0.0014/h** | — |

Before 2026-10-13, GPU prices were 1,500–3,300× below the compute price of the same GPU-hour; the hourly table was placeholders.

## What things cost

| Example | Per hour | Per month | Comparable |
|---|---|---|---|
| Static site | $0.0014 | $1.02 | free tier covers one |
| Small web container: 0.5 vCPU, 1 GB, 1 GB disk | $0.0056 | $4.05 | Fargate $18.0 |
| GPU endpoint replica: standard GPU, 4 vCPU, 16 GB, 50 GB | $0.36 | $265 | RunPod 4090 $0.34–0.74/h |
| GPU endpoint replica: H100, 8 vCPU, 64 GB, 200 GB | $2.19 | $1,602 | RunPod $2.89–3.49/h, Akash $2.72 |
| H100 workstation, interruptible, same spec | $1.10 | — | spot ≈ half of on demand |

At $0.10 per CLD, $0.36/h is 3.6 CLD/h. Testnet credits are 10 CLD a day, enough for about 2.7 hours of a standard GPU
endpoint a day.

## Machines (Run → Machines, docs/WORKSTATIONS.md §11)

No new rates: a machine is a CPU workstation, priced by the vCPU, RAM, container-disk and volume rates above
(`priceUsdPerHour`, kind workstation). Every machine has a 10 GB root disk (the container's own layer) and an encrypted
home volume of 10–100 GB. Worked out with the default rates, 730 hours a month, $0.10 per CLD:

| Size | vCPU + RAM + 10 GB root disk | + 20 GB volume | Per hour | Per month | CLD per hour |
|---|---|---|---|---|---|
| S: 1 vCPU, 2 GB | 0.007 + 0.004 + 0.0005 = $0.0115 | + $0.002 | **$0.0135** | $9.86 | 0.135 |
| M: 2 vCPU, 4 GB | 0.014 + 0.008 + 0.0005 = $0.0225 | + $0.002 | **$0.0245** | $17.89 | 0.245 |
| L: 4 vCPU, 8 GB | 0.028 + 0.016 + 0.0005 = $0.0445 | + $0.002 | **$0.0465** | $33.95 | 0.465 |

Each further 10 GB of volume adds $0.001/h ($0.73 a month): an L with the 100 GB maximum is $0.0545/h ($39.79 a month).
A stopped deployment's volume (machines, workstations, containers) is billed at the volume rate, per full hour, while it is kept (`keepDays`), and its node's provider earns it. Without credits the hour is not charged and the volume still stays until its keep period ends. During the beta machines are paid
from the balance, which free test credits fill (10 CLD per claim: about 74 hours of an S).

## December 2026 revision (proposed 2026-12-11; live)

**Why.** Cloudana is now compared with general-purpose clouds for always-on CPU boxes, not only with GPU clouds. The old
table charged too much for vCPU and too little for RAM, while RAM is what a server runs out of first (a 2-socket R440
with 32 GB fills its memory with half its cores idle). The revision moves price from vCPU onto RAM and halves container
disk; GPU, volume, static-site and compute-job prices are unchanged.

| Rate | Before | After |
|---|---|---|
| vCPU | $0.010/h | **$0.007/h** |
| RAM | $0.0012/GB-h | **$0.002/GB-h** |
| Container disk | $0.0001/GB-h | **$0.00005/GB-h** |

**What it does to common sizes** (730 h, a machine with its 10 GB root disk and a 20 GB volume): S $11.24 → $9.86,
M $20.29 → $17.89, L $38.40 → $33.95 (about 12% less); small web container $4.60 → $4.05. GPU endpoints move by less
than 1% (RAM-heavy H100 replica $1,590 → $1,602). A 4 vCPU / 8 GB / 160 GB always-on container is $37.96 a month.

**Against the market** (prices read on each provider's own pricing page, 2026-12-10/11; 4 vCPU and 8 GB unless noted):

| Provider and plan | Disk | Per month | Bandwidth included |
|---|---|---|---|
| Hetzner CX33 (EU, shared vCPU) | 80 GB | €8.99 (≈ $10.52) | 20 TB |
| Hetzner CPX31 (US, Ashburn) | 160 GB | €62.99 (≈ $73.70) | 3 TB |
| DigitalOcean Basic | 160 GB | $48 | 5 TB |
| DigitalOcean CPU-Optimized | 50 GB | $84 | 5 TB |
| AWS Lightsail Compute-Optimized | 320 GB | $84 | bundled |
| Cloudflare Containers standard-4 (4 vCPU, 12 GB), always on | 20 GB | ≈ $139 at 25% CPU, ≈ $297 at 100% | 1 TB |
| **Cloudana, after this revision** (4 vCPU, 8 GB, 160 GB container) | 160 GB | **$37.96** | not metered yet (B-28) |

Cloudana stays under every US option and Cloudflare Containers; Hetzner's EU shared boxes stay cheaper and are not a
fight worth pricing into. Edge, CDN and GPU-at-scale are not where Cloudana competes (no CDN, one region with nodes).

**Who keeps what** (the fee split since 2026-12-01: 86% provider, 12% treasury, 2% destroyed), per month:

| Size | Price | Provider 86% | Treasury 12% | Destroyed 2% |
|---|---|---|---|---|
| Machine S | $9.86 | $8.48 | $1.18 | $0.20 |
| Machine M | $17.89 | $15.39 | $2.15 | $0.36 |
| Machine L | $33.95 | $29.20 | $4.07 | $0.68 |
| 4 vCPU / 8 GB / 160 GB container | $37.96 | $32.65 | $4.56 | $0.76 |

**Provider check (data-center node #1, an R440 at $85 a month).** Sold as 14 vCPU, 28 GB RAM and 600 GB of container
disk, it grosses $170.50 a month at the old rates and $134.30 at the new ones; the provider's 86% is $146.63 or
$115.50, so it breaks even at 58% or 74% sold. The cut is paid by the provider's margin, not the treasury's share: the
12% / 2% split is unchanged and hosting earns no lane-B subsidy, so tokenomics are untouched. A RAM upgrade, not a
price rise, is what makes this box comfortable (128 GB at these rates grosses about $350 a month).

## One structural change this needs
GPUs are priced by two classes today, and "datacenter" lumps a T4 with an H100. The table uses **three tiers by the
GPU the user asks for**: standard (under 40 GB), large (40–80 GB, pre-Hopper) and H100-class. The node's GPUs are
classified the same way from nvidia-smi names and memory. "Any" class goes away: the user picks a tier, and a tier is
placed only on GPUs of that tier, so an H100 owner is never paid the standard price.

## Sources
- RunPod: [Northflank](https://northflank.com/blog/runpod-gpu-pricing), [Thunder Compute](https://www.thundercompute.com/blog/runpod-pricing-vs-thunder-compute), [gpucost.org](https://gpucost.org/provider/runpod)
- Vast.ai: [getdeploying.com](https://getdeploying.com/gpus/nvidia-rtx-4090), [SynpixCloud](https://www.synpixcloud.com/blog/vast-ai-vs-runpod-rtx-4090-pricing)
- AWS Fargate: [AWS](https://aws.amazon.com/fargate/pricing/), [Cloudchipr](https://cloudchipr.com/blog/aws-fargate-pricing)
- Akash and H100 market: [Akash](https://akash.network/the-bid/h100-rental-price-2026-cost-per-hour/), [computeprices.com](https://computeprices.com/providers/akash/gpus/h100)

## Spend caps

An owner can cap hosting spend per UTC month (`PUT /v1/account/spend-cap`, in dollars or µCLD). A create or restart
that would pass it is refused; a running deployment is billed for the hour it served and then stopped. See
`docs/SPEND_CAPS.md`.
