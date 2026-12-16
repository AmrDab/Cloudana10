from __future__ import annotations

import hashlib
import hmac
import json
import os
import time
import unittest

import _fakes  # noqa: F401  (puts src/ on the path)

import cloudana
from cloudana import Cloudana, webhooks

# Generated per run: no secret-looking literal in the repository.
SECRET = os.urandom(32).hex()
BODY = json.dumps({"id": "evt_1", "type": "spend_cap.80", "createdAt": 1765000000000, "data": {"monthlyCapUcld": 100, "monthToDateUcld": 80}})
NOW = 1_765_000_000


def sign(t: int, raw: str, key: str = SECRET) -> str:
    """The header the API sends (client/api/src/services/webhooks.service.ts)."""
    return f"t={t},v1={hmac.new(key.encode(), f'{t}.{raw}'.encode(), hashlib.sha256).hexdigest()}"


class Verify(unittest.TestCase):
    def test_valid(self) -> None:
        self.assertTrue(webhooks.verify(SECRET, sign(NOW, BODY), BODY, now=NOW))

    def test_bytes_body(self) -> None:
        self.assertTrue(webhooks.verify(SECRET, sign(NOW, BODY), BODY.encode(), now=NOW))

    def test_tampered_body(self) -> None:
        self.assertFalse(webhooks.verify(SECRET, sign(NOW, BODY), BODY.replace("80", "81"), now=NOW))

    def test_tampered_signature_or_timestamp(self) -> None:
        h = sign(NOW, BODY)
        flipped = h[:-1] + ("1" if h.endswith("0") else "0")
        self.assertFalse(webhooks.verify(SECRET, flipped, BODY, now=NOW))
        self.assertFalse(webhooks.verify(SECRET, h.replace(f"t={NOW}", f"t={NOW + 1}"), BODY, now=NOW))

    def test_other_secret(self) -> None:
        self.assertFalse(webhooks.verify(os.urandom(32).hex(), sign(NOW, BODY), BODY, now=NOW))

    def test_expired(self) -> None:
        self.assertFalse(webhooks.verify(SECRET, sign(NOW - 301, BODY), BODY, now=NOW))
        self.assertTrue(webhooks.verify(SECRET, sign(NOW - 300, BODY), BODY, now=NOW))

    def test_future_and_tolerance(self) -> None:
        self.assertFalse(webhooks.verify(SECRET, sign(NOW + 301, BODY), BODY, now=NOW))
        self.assertTrue(webhooks.verify(SECRET, sign(NOW - 1000, BODY), BODY, now=NOW, tolerance_sec=2000))

    def test_clock_by_default(self) -> None:
        t = int(time.time())
        self.assertTrue(webhooks.verify(SECRET, sign(t, BODY), BODY))
        self.assertFalse(webhooks.verify(SECRET, sign(t - 3600, BODY), BODY))

    def test_malformed_headers(self) -> None:
        for h in ["", "garbage", f"t={NOW}", "v1=abcd", f"t=abc,v1={'0' * 64}", f"t={NOW},v1=zz", f"t={NOW},v1={'0' * 63}", None]:
            self.assertFalse(webhooks.verify(SECRET, h, BODY, now=NOW), h)
        self.assertFalse(webhooks.verify("", sign(NOW, BODY), BODY, now=NOW))

    def test_available_on_client_and_package(self) -> None:
        self.assertIs(Cloudana(api_key="x").webhooks.verify, webhooks.verify)
        self.assertIs(cloudana.webhooks, webhooks)


if __name__ == "__main__":
    unittest.main()
