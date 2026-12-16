"""Deploy a container, wait until it serves, print its URL, then stop it.

    export CLOUDANA_API_KEY=cld_sk_...   # a key with the read and deployments scopes
    python examples/deploy_container.py
"""

import os
import sys

from cloudana import Cloudana, CloudanaError

cld = Cloudana(base_url=os.environ.get("CLOUDANA_BASE_URL", "https://api.cloudana.io"))  # key from CLOUDANA_API_KEY

body = {
    "name": "hello",
    "kind": "container",
    "spec": {
        "image": "nginxinc/nginx-unprivileged:1.27",
        "ports": [{"container": 8080}],
        "cpu": 500,
        "memMb": 512,
        "storageMb": 1024,
        "health": {"path": "/"},
    },
    "labels": {"app": "hello"},
}

try:
    # Price it first: nothing is held.
    quote = cld.deployments.quote(body)
    print(f"price: ${quote['pricePerHourUsd']}/h, holds {quote['holdUcld']} uCLD of {quote['balanceUcld']}, capacity now: {quote['capacityNow']}")
    key_cap = quote["keyCap"]
    if quote["holdUcld"] > quote["balanceUcld"] or not quote["spendCap"]["allowed"] or (key_cap is not None and not key_cap["allowed"]):
        sys.exit("Not enough credits, or a spend cap would refuse it: ask the account owner.")

    # create() sends an Idempotency-Key; keep it to retry safely if you never saw the answer.
    d = cld.deployments.create(body)
    print(f"created {d['id']} (idempotency key {d['idempotencyKey']})")

    w = cld.deployments.wait(d["id"], for_="running", timeout_sec=float(os.environ.get("WAIT_SEC", "600")))
    if w["reached"]:
        print(f"running at {w['deployment']['url']}")
    else:
        print(f"not running yet: outcome {w['outcome']}, status {w['deployment']['status']} {w['deployment']['statusReason'] or ''}")

    cld.deployments.stop(d["id"])
    print("stopped")
except CloudanaError as e:
    sys.exit(f"Cloudana API error {e.status} {e.code}: {e.message}")
