# Cloudana Whitepaper

### Useful Compute, Honestly Decentralized

**Version 2.1 — October 2026**
*Supersedes v2.0 (June 2026) and v1.0 (March 2026). v2.0 corrected v1.0's architectural overstatements. This revision replaces v2.0's drip-emission tokenomics (§6) with the burn-and-mint-per-verified-job model that is actually implemented, publishes the mainnet genesis and vesting table, and marks the staking/challenger design as superseded. Decision record: [DECISIONS_CONSENSUS.md](DECISIONS_CONSENSUS.md).*

> **Disclaimer.** This document describes a protocol design and its mechanics. It is not investment advice, and nothing here is a representation about the future value of CLD. CLD is a utility token used to pay for and coordinate compute. Token classification varies by jurisdiction; Cloudana has not made and does not make any legal determination on your behalf. Consult your own counsel. Cloudana runs on a testnet today; testnet CLD has no monetary value.

---

## 1. What Cloudana Is

Cloudana is a decentralized datacenter: a decentralized physical infrastructure network (DePIN) for compute. Independent providers contribute heterogeneous hardware — CPUs, GPUs, storage nodes, from a home PC to a full rack — and users run real workloads on it: AI/ML inference and training, scientific computing, web hosting, and batch jobs. One orchestrator assigns every job and sets its price; payment is designed to settle through a smart contract on Base (the testnet contract was deployed 2026-12-14 and has settled hourly since 2026-12-17; the mainnet one is not deployed yet).

Cloudana's distinguishing bet is **Proof of Useful Work (PoUW)**: for matrix-heavy workloads, the cryptographic work that secures a provider's reward *is the user's computation itself*. The provider doesn't burn energy on a throwaway puzzle (Bitcoin) and isn't merely trusted to have run the job (most DePINs) — the proof and the product are the same matrix multiplication.

**What v1.0 overclaimed, and this version corrects.** v1.0 described the system as having "no backend" and being "trustless" at testnet. That is not accurate today and we will not market it that way. The current testnet uses a **trusted orchestrator** that checks every matrix answer with Freivalds, re-runs the PoUW transcript on a random 1 in 10 jobs, and will post settlement batches to a contract on Base Sepolia once it is deployed. This is a normal, defensible starting point — it is how comparable networks launch — but it is **orchestrator-coordinated**, not "completely decentralized." Trustlessness needs an on-chain check in the critical path; the planned one is an on-chain Freivalds challenge against a bonded poster (Section 7). We would rather state our trust model plainly than have it discovered.

---

## 2. The Problems We Address

**Cloud centralization.** A handful of hyperscalers control most cloud capacity, with opaque pricing and 40–60% gross margins. Heterogeneous, independently-owned hardware can undercut this if it can be coordinated and verified.

**Wasted consensus energy.** Proof-of-Work chains spend enormous compute on puzzles with no use outside securing the chain. If the securing work were *also useful*, that energy produces value twice.

**The DePIN verification problem.** Decentralized compute networks must answer "did the provider actually do the work?" Re-execution is expensive; pure trust is weak. For matrix jobs, Cloudana answers it today by binding the work to its assignment, checking every answer with Freivalds and re-executing a random sample at the orchestrator, with provider pay held and clawed on a failed sample; other services are probed.

---

## 3. Proof of Useful Work (PoUW)

### 3.1 Foundation

Cloudana's PoUW is a direct implementation of Komargodski & Weinstein, *"Proofs of Useful Work from Arbitrary Matrix Multiplication"* (IACR ePrint 2025/685). The key property: the hardness comes from the **transcript of intermediate computation blocks**, not from the final output. The output of a matrix multiply can be shortcut with low-rank tricks; the full block-by-block transcript cannot. That is what makes the work both useful (it computes a real product) and hard to skip (the transcript needs the full multiply). In Cloudana today only the orchestrator checks the transcript, by re-executing it; nobody else can check it more cheaply than by redoing the multiply.

### 3.2 The cuPOW Protocol (as implemented)

For a real workload supplying matrices A and B:

1. **Encode.** Derive low-rank noise E = Eₗ·Eᵣ and F = Fₗ·Fᵣ deterministically from a seed σ issued at assignment: a hash of the job, the assigned node, a nonce and the latest Base block hash. Form A′ = A+E, B′ = B+F.
2. **Block multiply.** Compute A′·B′ in r×r blocks, hashing every intermediate block into a transcript. Block size r ≈ n^0.3.
3. **Proof.** z = SHA-256(σ ‖ H(transcript) ‖ H(A) ‖ H(B)). A certificate is valid when z has the required leading-zero bits (difficulty).
4. **Decode.** Recover the clean product C = A·B in O(n²·r) — far cheaper than the O(n³) multiply already performed. **C is the answer the user paid for.**

The provider submits the certificate *and* the decoded result. The orchestrator Freivalds-checks the result, on a random sample of jobs (1 in 10) also verifies the certificate by re-executing the transcript over the job's own matrices, and returns C to the user. One operation, two outputs: a verifiable proof and a useful product.

### 3.3 CLD is minted only for real, paid work

CLD is minted **only** for a verified certificate backed by a funded user job (Section 6.2). A provider cannot run random throwaway matrices and collect rewards; filler work earns nothing. This is enforced at the orchestrator (`backedByWorkload` gating) and is the structural defense against self-dealing emission farms. *(This corrects the v1.0-era implementation, where the miner ran on random matrices — that is now wired to real workload inputs.)*

---

## 4. Multi-Tier Workloads

Not all compute is a matrix multiply, so PoUW is not the verification method for everything. Cloudana uses three tiers:

- **Tier 1 — Standard** (static hosting today; APIs, databases, CI later). Served through a Cloudana gateway and probed every minute for reachability and a content hash of the uploaded files; the orchestrator can stop a deployment. Paid by fees only — **no subsidy**.
- **Tier 2 — Optimistic** (containers, ETL, transcoding, batch). Health-probed today; fraud-proof windows later. Paid by fees only until a proof exists.
- **Tier 3 — PoUW** (matrix-multiplication jobs). Answer-checked (Freivalds) on every job and re-executed by the orchestrator on a random sample (1 in 10, and every job for a new node's first 10; provider pay held 24 h and clawed on a failed sample), with the transcript bound to its assignment by σ. This is the tier where proof and product coincide, and the only tier eligible for the subsidy lane.

A user does not choose a tier manually. They describe what they need to run; the platform classifies the workload and routes it. The complexity is ours, not theirs. *(v2.0 described a bonded "challenger network" for Tiers 1–2; that design is superseded — see §6.4.)*

### 4.1 Verification tiers (as built, October 2026)

Each service is labelled by what is actually checked, never more. These labels supersede the tier numbers above where they differ.

- **Proven** — the answer is checked exactly. *Matrix jobs:* Freivalds on every answer; the full cuPOW transcript re-executed on a random 1 in 10 (on every job for a new node's first 10). *int8 MLP blocks* (agent ≥ 1.7.0) and *chained int8 models* (L ≤ 16 blocks, width ≤ 64 today; agent ≥ 1.8.0), both on the user's own weights: the node commits to every segment, then 2 of 4 segments (a block) or max(3, L) of 4·L, drawn uniformly (a model), are opened and checked exactly within 30 s. One faked segment is caught with probability ½ per job for a block and at least ¼ per job for a model — a per-job probability, so "caught within N jobs" is an average, not a guarantee. Provider pay is held 24 h; a failed check refunds the owner (int8), claws the node wallet's held pay and suspends the node.
- **Possession proven** — storage. Nodes hold AES-GCM encrypted copies of job results and answer Merkle challenges on random 64 KiB leaves, with re-challenges, audits and cooldowns. It shows a copy can be retrieved, not that it is replicated.
- **Probed** — static sites (content hash every minute through the relay), containers and GPU workstations (health and reachability), and AI endpoints running the user's own model server. Only time a probe saw working is charged.
- **Planned** — spot-checked inference for AI endpoints (B-19), which needs a GPU node. Cloudana never picks or brands a model; a user's own model on a GPU endpoint is not verified today.

Not every job is re-executed: matrix transcripts are re-run on a sample, int8 jobs are checked on drawn segments only.

---

## 5. Plug-and-Play Providers, Heterogeneous Hardware

Cloudana's onboarding promise is **flash-and-go**: a provider installs once, and the node detects what it is.

- **Auto-detection.** On startup the node fingerprints CPU, RAM, disk, and any NVIDIA GPUs (model + VRAM), classifies itself into a hardware tier (CPU-only, edge, storage, GPU-mid, GPU-high), and derives a stable device ID for one-claim-per-device anti-Sybil.
- **No bidding.** Providers do not haggle and users never pick a provider. Capacity is self-reported via detection; the price is protocol-set (Section 6.2); the orchestrator assigns each job by a weighted random draw among the nodes that fit. A provider may set a floor price below which it won't take work; the orchestrator still sets the price.
- **No stake.** A node caught faking work loses its held pay (held 24 h, clawed across its payout wallet) and is suspended; the subsidy lane vests and can be clawed back before it does (§6.4).

**On GPUs and clustering — honestly.** Cloudana does not tightly cluster GPUs across nodes (no NVLink-equivalent over the public internet; latency makes it impractical). Instead:

- **Single-node fit.** Most inference and small/medium training jobs run whole on one node selected to fit the model's memory and compute needs.
- **Request-level parallelism.** Large batch inference is sharded across independent nodes at the request level — embarrassingly parallel, no tight coupling required.
- **What we don't claim.** We do not claim to assemble a virtual H100 cluster from consumer cards. Workloads that genuinely require a tightly-coupled multi-GPU fabric are out of scope for now, and we say so.

From the user's side this is invisible: they select the model and scale they need, and the backend handles placement.

---

## 6. Tokenomics — CLD Is Minted Per Verified Job

### 6.1 What earlier versions got wrong

v1.0 specified a fixed 1B supply with Bitcoin-style emission halving to **zero**. For a useful-work network this is self-defeating: the work must keep happening, so the incentive to keep providers online must never reach zero.

v2.0 replaced that with an 8%-per-year drip of "mining rewards" decaying to a 1.5% tail, paid from an emission controller, and a genesis table whose allocations summed to 60%. The drip was never built. What shipped — and what this section now documents — is different: **new CLD exists only because someone paid for real, verified computation.** The subsidy that bootstraps the network is small, capped and declining, with a floor of 1% of genesis a year.

### 6.2 The model: burn the fee, mint for the verified job

CLD is created only for verified work: a paid job, or (when no paid job is queued) a protocol job the orchestrator issues to an idle node.

1. The user is quoted a price in US dollars and pays a fee **F** in CLD at the rate on the quote. It is held in escrow until the job verifies.
2. At settlement the **whole fee is burned**.
3. For the verified job, the provider is **minted 86% of F**, the protocol treasury is **minted 12% of F**, and **2% of F is destroyed for good** (net burn).
4. If the job is proven work, the orchestrator's random draw chose that provider *and* the cluster gate passed, a **capped subsidy** (lane B) is minted on top.
5. With no paid job queued, idle nodes receive **protocol jobs** (no fee, so no lane A and nothing for the treasury); what is left of the epoch's lane-B budget after paid jobs is minted to them pro rata by verified units, under the subsidy's cluster rule (nothing unless three independent payout wallets took part, no wallet above half of it). Issuance is bounded by the same budget either way, and nothing is minted without verified work.

Burn-then-mint rather than a plain transfer gives the contract one invariant to enforce: `minted ≤ fees burned × 98% + subsidy allowance`. The split is enforced on-chain at mainnet (treasury ≥ 3% of fees burned, provider + treasury ≤ 98%); on testnet it is applied in the ledger and checked by the settlement contract on every posted batch. The treasury share is a one-way-down knob.

**Price.** Prices are in US dollars. You pay in CLD at the rate on your quote. The rate enters in one place only: how many CLD a quote asks for. Testnet uses a fixed reference rate of $0.10 per CLD; after listing, the rate is a one-hour average of the public CLD/USDC pool. A quote, rate included, is locked for five minutes. Compute jobs are priced in **nano-dollars per tera-multiply-add** (about $2.02 per H100-hour of matrix work) plus a $0.0001 base fee; that price is set by a utilization controller — it moves at most ±2% per hour toward a 70% utilization target and holds when the network is idle. Hourly services have fixed dollar prices: static site $0.0014/h (≈ $1/month), vCPU $0.007/h, RAM $0.002/GB-h, container disk $0.00005/GB-h, workstation volumes $0.0001/GB-h, and GPUs by tier — standard (under 40 GB) $0.30/h, large (40–80 GB, A100-class) $1.20/h, H100-class $2.00/h. Interruptible runs are half price. Settlement is in CLD: the ledger, the split and the settlement contract see only CLD, and there is no oracle in settlement. Testnet prices are shown in dollars for reference; test CLD has no value. Users may add a ceiling, providers a floor; both are optional. The mainnet launch compute price is taken from the testnet median.

**Subsidy (lane B).** While the network bootstraps, a provider chosen by the random draw for proven work (matrix jobs) also receives `S = ρ·F` with ρ ≤ 0.04. ρ is capped so that 0.86 + ρ < 1: paying yourself always returns less than you paid, even if you own every node. Lane B is withheld when fewer than N_MIN independent clusters are online, and withheld from any single operator whose share of the epoch's eligible work exceeds S_CAP (testnet N_MIN 3 / S_CAP 0.5; mainnet 5 / 0.34). If an epoch's lane-B entries add up to more than its budget, every entry is scaled by the same factor when the epoch closes (pro rata); the provider's 86% is paid in full. Hosting and other unproven services earn no subsidy. The budget is set in CLD, as a share of genesis supply, not in dollars. The total lane B minted in a year is capped by the **subsidy allowance**:

| Period | Annual allowance (illustrative on a 100M genesis) |
|---|---|
| Years 1–4 | min(chain allowance, 4% of genesis) ≤ 4.0M CLD/yr |
| Years 5–8 | ≤ 2.0M CLD/yr (halved) |
| Years 9 onwards | ≤ 1.0M CLD/yr (halved; the floor, 1% of genesis) |

Unused allowance is never minted. Lane B vests before it can be claimed (1 hour on testnet, 7 days at mainnet); a guardian can void it before vesting.

**Annual mint ceiling.** Independently of the schedule, the token contract refuses to let net new supply (mints minus burns) grow by more than 10% of the supply at the start of each year, across all lanes and the treasury. It is net because every settled fee is burned and mostly re-minted; a gross cap would stop payouts on a busy network. No role can mint outside this ceiling.

**Supply dynamics.** Net supply change per year ≈ subsidy minted − 2% of fees. Supply grows mildly while the subsidy exceeds the net burn and shrinks once annual fees exceed 50× the subsidy actually minted. Where that crossover falls depends entirely on paid usage; the 20-year simulation at `/control/economics` shows scenarios, not a forecast.

**Settlement.** The provider's and treasury's amounts are fixed when the job verifies; lane B is fixed when its epoch closes. The orchestrator batches them into epochs (1 hour on testnet, 24 hours at mainnet) and posts one Merkle root per epoch; a guardian may veto within the window (1 h testnet, 24 h mainnet); after it, the fees are burned, the treasury is minted, and lane A becomes claimable. Batching is delivery, not the reward unit — nothing is "earned per epoch."

### 6.3 Genesis and allocation

**Testnet.** A fresh 1,000,000 CLD token on Base Sepolia, minted to the testnet treasury, with the settlement contract as its only minter. It has no monetary value and is abandoned at mainnet; only provider reliability history and "founding provider" status carry over. There is no points or airdrop formula.

**Mainnet genesis: 100,000,000 CLD**, all vesting enforced on-chain:

| Allocation | Share | Amount | Vesting |
|---|---:|---:|---|
| Protocol treasury | 40% | 40M | 6-month cliff, then 48-month linear |
| Ecosystem (datacenter-partner bootstrap, free tier, grants) | 25% | 25M | released at most 10% of the allocation per year |
| Team and advisors | 20% | 20M | 12-month cliff, then 36-month linear |
| Liquidity | 10% | 10M | at genesis; pool sized to ≥30× daily fees |
| Testnet retro (founding providers) | 5% | 5M | by verified reliability history; terms set with counsel before mainnet |
| **Total** | **100%** | **100M** | |

Provider rewards are **not** an allocation: they are minted per verified job under §6.2, on top of genesis. The free tier (one static site per verified identity) is a customer the Ecosystem allocation pays for at normal fees — it is not new emission. The datacenter-partner bootstrap is paid from the Ecosystem allocation, not from the subsidy lane.

### 6.4 Superseded: staking, slashing and challengers

v2.0 §6.4 and §7.1 described provider bonds, 50% slashing and a bonded challenger network. **That design is superseded and not built.** Providers post no stake. Honesty is enforced by: Freivalds checks on every result, the orchestrator's re-execution of a random sample of transcripts (provider pay held 24 h and clawed on a failed sample), segment challenges on int8 jobs, hash-checked hosting probes, and clawing the held pay and suspending a node caught faking work. Browser verifiers (with **planted tasks** that test the verifier) are a public re-check; their verdicts do not change outcomes. The **lane-B vesting period acts as the bond**: subsidy for a job later found fraudulent is voided by the guardian before it vests. After mainnet, an on-chain Freivalds challenge against a poster bond replaces the guardian for this role (see `DECENTRALIZATION_ROADMAP.md`). The legacy `StakingManager` and `ChallengeManager` contracts are abandoned.

---

## 7. Security and the Path to Trustlessness

### 7.1 Testnet (today): orchestrator-coordinated

- The orchestrator first Freivalds-checks the decoded result (entries are bounded, so the check is exact over the integers), then, on a random sample of jobs (1 in 10, and every job for a new node's first 10), verifies the PoUW certificate by re-running the block multiply over the job's own matrices and checking the transcript hash; provider pay is held 24 h and clawed if a sampled check fails.
- Replay is blocked by σ: it is issued at assignment and bound to the job and the node, so a certificate cannot be precomputed, reused or copied.
- Browser verifiers re-check finished public jobs, with planted wrong answers to catch careless verifiers. It is a public re-check: verdicts do not change any job's outcome. Verifier credits are points, not CLD.
- Settlement is a Merkle root per epoch on Base Sepolia, posted by a keeper that runs isolated from the API, with a veto window and a guardian multisig. The v2 settlement contract was deployed there on 2026-12-14; since 2026-12-17 it settles an epoch for each hour that has entries.
- Instructions sent to nodes are signed with a key that holds no funds; nodes ignore anything unsigned or stale.
- **Honest limitation:** the orchestrator is trusted to verify correctly and a poster key submits batches. If that key is compromised, the guardian's veto and the on-chain mint invariants (§6.2, §7.3) bound the damage, but we do not call this trustless.

### 7.2 After mainnet (target): on-chain Freivalds challenges

The planned trustless path is an on-chain Freivalds challenge against a bonded poster: anyone can challenge a posted result, the contract runs a Freivalds check on the disputed job in n² steps, and the poster's bond is slashed if the result was wrong. It checks the answer users pay for, only on disputed jobs. The Groth16 proof over the transcript described in earlier versions is not being built and is not the plan; the circuit is a stub. Matrix inputs are public by default. This is the milestone — not the testnet — at which "decentralized verification" is an honest claim.

### 7.3 Bounded mint authority

The settlement contract is the token's **only minter**. It can mint only against a posted, un-vetoed epoch, never more than 98% of the fees burned in that epoch plus the subsidy allowance, and the token itself refuses to exceed the annual ceiling (§6.2). No party can mint outside these bounds even while the orchestrator coordinates distribution. Admin, poster and guardian roles sit under a Safe; a 48-hour timelock is added before mainnet.

---

## 8. Roadmap

- **Now — Testnet (Base Sepolia).** Verified matrix jobs and static hosting on home and datacenter nodes; per-job burn-and-mint with the 86/12/2 split; hourly epochs with veto; fresh token and settlement contract under a Safe (deployed 2026-12-14, settling hourly since 2026-12-17); signed node instructions. Exit: 30 days of hourly epochs finalized, including a veto drill.
- **Next — Incentivized testnet.** Two datacenter partners and at least 15 home nodes; the first public job; the free static tier behind the gateway; epoch leaves and draw seeds published so anyone can recompute roots and replay draws. Exit: ≥3 independent clusters with the largest ≤30% for 60 days; utilization held at 0.6–0.8 for 30 days; counsel engaged.
- **Then — Mainnet.** 100M genesis with on-chain vesting (§6.3); 24-hour epochs; fee split enforced on-chain; timelock; audits; liquidity pool ≥30× daily fees; capped free tier.
- **After mainnet — Trustless verification.** On-chain Freivalds challenges against a bonded poster, so a wrong posted result can be disputed without trusting the orchestrator.

---

## 9. Honest Competitive Position

| | Akash | Render | io.net | Cloudana |
|---|---|---|---|---|
| Model | Reverse auction | GPU render | GPU aggregation | Orchestrator-assigned datacenter |
| Verification | Reputation | Proof-of-render | Monitoring | **PoUW (Tier 3) + probes** |
| Issuance | Fixed utility | Work token | Dynamic | **Minted per verified job + capped subsidy** |
| Useful work as proof | No | No | No | **Yes (matrix tiers)** |

Cloudana's edge is real for matrix-heavy compute, where proof and product coincide and issuance is backed by paid demand. We do not claim advantage where we don't have one: for tightly-coupled large-cluster training, dedicated GPU clouds remain better suited today.

---

## 10. Conclusion

Cloudana turns the energy a chain would waste into computation a user actually wants, mints CLD only for work someone paid for and the network verified, and onboards hardware by detection rather than configuration. We are shipping this as an honestly-labeled testnet — orchestrator-coordinated today, checkable by anyone once the check is on-chain — because the difference between those two claims is exactly the difference we intend to earn. Nothing about CLD is a promise of price or return.

---

*Appendix references: Komargodski & Weinstein (2025), IACR ePrint 2025/685; Cloudana contract suite v2 (CLDToken, CloudanaSettlement). The legacy suite (EmissionController, RewardContract, POUWVerifier, StakingManager, ChallengeManager, ProviderMinter, ProviderRegistry, WorkloadRegistry) is abandoned and will not be deployed at mainnet.*
