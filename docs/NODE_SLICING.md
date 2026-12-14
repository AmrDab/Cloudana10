# Splitting one server between tenants

How a Cloudana node is divided between customers, what is built today, what this change adds, and what comes next.
Written for the first datacenter node (Computus R440: 2x Xeon Silver 4208, 16 cores / 32 threads, 32 GB RAM, 900 GB
disk, no GPU), but the rules apply to every node.

## 1. What every tenant gets today (as built)

Each customer workload is one Docker container started by the agent (`node-agent/src/container.ts`,
`workstation.ts`, `hardening.ts`):

| Resource | How it is enforced | Where |
|---|---|---|
| Kernel | gVisor (`--runtime=runsc`) for every non-GPU container: a user-space kernel between the tenant and the host. No KVM needed. The node refuses a start once runsc is gone (no silent downgrade). | `sandboxArgs`, `preStartCheck` |
| Privileges | `--cap-drop=ALL`, `no-new-privileges`, at most 512 processes | `hardeningArgs` |
| CPU | `--cpus` = the spec's millicores (a CFS quota: a hard ceiling, not a share) | `container.ts`, `workstation.ts` |
| RAM | `--memory` and `--memory-swap` set equal: a hard cap, no swap | `hardeningArgs` |
| Disk | `--storage-opt size=` on overlay2 over xfs with project quotas; machines also get a LUKS2-encrypted volume (a sparse loop file, 20 GB) per deployment | `hardening.ts`, `volumes.ts` |
| Network | one bridge, `cld-tenant`, with inter-container traffic off; iptables drops traffic to private, link-local, CGNAT and metadata addresses, and outbound mail (25, 465, 587) | `hardening.ts` |
| Inbound | none published; everything comes through the relay (16 raw TCP streams per node, 8 per deployment) | `shared/relay-protocol.ts` |

The scheduler (`client/api/src/services/deployment-duties.service.ts`, `fits`) places a container only where its CPU
and RAM fit what the node announced, minus a host reserve. It never overcommits either.

## 2. What this change does

Before: every node kept 1 GB of RAM and no CPU for itself, and ran at most 5 containers whatever its size. On the R440
that would have meant five customers on a 32-thread, 32 GB server.

After:

- **Host reserve** (`hostReserve`): RAM is an eighth of the node, at least 1 GB and at most 4 GB. CPU is 2 threads on a
  node with 16 or more, 1 on a node with 8 or more, none below. The R440 keeps 2 threads and 4 GB.
- **Container cap** (`containerCap`): one container per 2 GB of tenant RAM, never fewer than the old 5 (so small home
  nodes are unchanged) and never more than 32.

On the R440: 30 threads, 28 GB and 14 containers for tenants.

| Size | vCPU / RAM | How many fit | What runs out first |
|---|---|---|---|
| S | 1 / 2 GB | 14 | RAM and the cap together; 16 threads stay idle |
| M | 2 / 4 GB | 7 | RAM |
| L | 4 / 8 GB | 3 | RAM |
| Mixed | e.g. 2 L + 4 M + 2 S | 8 | RAM |

## 3. Overcommit policy

- **RAM: never.** A tenant's memory is a hard cap and the scheduler sells only what exists.
- **CPU: not yet.** RAM runs out first on this server: fourteen S machines use 14 of 30 threads. Overcommitting CPU
  would add no customers. Revisit for CPU-heavy, low-RAM sizes (for example 4 vCPU / 2 GB render jobs); if added, cap it
  at 2:1 on a shared tier and never on a dedicated tier.
- **Dedicated tier (later):** pin cores with `--cpuset-cpus` so a tenant's threads never share a core with another
  tenant. Same scheduler, cores counted as whole threads.

## 4. A stronger tier: microVMs

gVisor stops most kernel attacks, but it is not a full VM: some software (Docker inside, some desktop and sound
stacks, kernel modules) does not run under it, and a determined attacker needs one gVisor bug plus one host bug.
A microVM gives each tenant its own Linux kernel behind hardware virtualization.

- **Pick: Kata Containers** (with Cloud Hypervisor, or Firecracker once a devmapper snapshotter is set up). The agent
  drives Docker, and Kata plugs in as one more runtime (`--runtime io.containerd.kata.v2`), so placement, volumes, the
  relay and billing stay the same. Raw Firecracker would mean a second agent code path.
- **Needs `/dev/kvm`.** The node must be bare metal, or a VM with nested virtualization turned on. gVisor does not need
  either. Check on day one:
  ```
  systemd-detect-virt          # "none" means bare metal
  ls -l /dev/kvm               # must exist
  grep -cE 'vmx|svm' /proc/cpuinfo   # more than 0
  ```
- **Per-tenant network** in that tier: one tap device per VM, nftables rules per tap (the same drops as today), and tc
  shaping per tap.

## 5. Still missing (in order)

1. **Disk IO limits.** Nothing stops one tenant from saturating the disk. Add `--device-read-bps` /
   `--device-write-bps` (cgroup v2 `io.max`) on the Docker xfs device, sized per slice.
2. **Bandwidth shaping.** No per-tenant rate limit; one tenant can fill the uplink. Add tc on each container's veth (or
   per tap in the microVM tier).
3. **Disk in the scheduler.** `storageMb` is enforced on the node but not counted when placing. Announce free disk and
   check it in `fits`.
4. **Relay streams.** 16 raw TCP streams per node is tight for 14 tenants with SSH or desktop sessions. Raise it, or
   count it per tenant.
5. **Sleep when idle.** A machine holds its RAM until stopped. Desktops that sleep when idle (as Fly does for Notcho)
   need stop-on-idle and start-on-request in the relay before they can share a node the same way.
