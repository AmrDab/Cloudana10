"""Receive Cloudana spend webhooks and check their signatures.

    export CLOUDANA_WEBHOOK_SECRET=...   # shown once by PUT /v1/account/webhook
    python examples/verify_webhook.py    # listens on :8080
"""

import json
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

from cloudana import webhooks

SECRET = os.environ.get("CLOUDANA_WEBHOOK_SECRET", "")


class Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))  # the raw bytes, before any JSON parsing
        if not webhooks.verify(SECRET, self.headers.get("Cloudana-Signature"), raw):
            self.send_response(400)
            self.end_headers()
            return
        event = json.loads(raw)
        # spend_cap.80, spend_cap.100, key_cap.80, key_cap.100, deployment.stopped, webhook.test
        print(event["type"], event["data"])
        self.send_response(204)  # answer 2xx within 5 s
        self.end_headers()


HTTPServer(("", 8080), Handler).serve_forever()
