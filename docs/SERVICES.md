# Services — the launch catalogue

What a user can run on the data-center server (region `us-east`, "US East · Virginia", a verified fleet). Prices are
the hourly dollar rates of [PRICES_USD.md](PRICES_USD.md) (vCPU $0.007/h, RAM $0.002/GB-h, container disk $0.00005/GB-h, volumes $0.0001/GB-h, at
least $0.0014/h), paid in CLD at the quoted rate. Cloudana never runs, picks or brands a model: users bring theirs.

| Service | What it is | Where it runs | Price |
|---|---|---|---|
| Machines | A Linux box reached by `cloudana ssh`, root inside gVisor, encrypted `/root` that survives stop/start ([WORKSTATIONS.md](WORKSTATIONS.md) §11) | sandboxed nodes with `encrypted-volumes` and the relay; any trust tier | S 1 vCPU/2 GB $0.0135/h · M 2/4 $0.0245/h · L 4/8 $0.0465/h (10 GB root disk, 20 GB volume; a 10 GB volume is $0.001/h less: S $0.0125/h) |
| Any-image containers | Any public image by tag or digest from docker.io, ghcr.io, quay.io, registry.k8s.io, gcr.io, public.ecr.aws or mcr.microsoft.com (`shared/image-ref.ts`), served at `https://<id>.cloudana.run` | `any-image` nodes of verified fleets only; curated images also on community nodes | by size: 0.5 vCPU, 1 GB, 1 GB disk ≈ $0.0056/h |
| CPU AI endpoints | An endpoint ([V4_ENDPOINTS_CONTRACT.md](V4_ENDPOINTS_CONTRACT.md)) with no GPU: replicas, key or public auth, health-checked. Curated serving templates (category "AI - CPU": llama.cpp server, Ollama, Text Embeddings Inference, Whisper ASR) take the model the user names | relay container nodes, no GPU needed; under gVisor on sandboxed nodes | per replica: L 4 vCPU/8 GB/20 GB ≈ $0.045/h · M 2/4/10 ≈ $0.0225/h |
| Coder workspaces | A machine whose agent dials out to the user's Coder deployment ([CODER.md](CODER.md)) | as machines | as machines |
| Static sites | Files served by hosting nodes at `https://<id>.cloudana.run` | any hosting node | $0.0014/h (≈ $1/month) |
| Compute jobs | Proven matrix work, paid per tera-multiply-add | any node | 1,400 n$/TMAC + $0.0001/job |

Driving these from a script or an AI agent: safe retries (`Idempotency-Key`), waiting for a state, labels and price
quotes are in [AGENT_API.md](AGENT_API.md).

## On the server
The agent runs with `CLOUDANA_ANY_IMAGE=1` (node-agent/README.md), so the node announces `any-image` and takes images
outside the curated list; with the sandbox (`runsc`) installed it runs every non-GPU container under gVisor. An image
outside the curated list is placed only on such a node of a verified fleet; community hosts run curated images only.
