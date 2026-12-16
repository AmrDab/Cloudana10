"""Spend webhook signatures (docs/SPEND_CAPS.md "Webhooks").

Each delivery carries ``Cloudana-Signature: t=<unix seconds>,v1=<hex>``, where
``v1 = HMAC-SHA256(secret, "<t>.<raw body>")``.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time
from typing import List, Optional, Union

__all__ = ["verify"]

_HEX64 = re.compile(r"^[0-9a-fA-F]{64}$")
_DIGITS = re.compile(r"^\d{1,12}$")


def verify(
    secret: str,
    signature_header: Optional[str],
    raw_body: Union[str, bytes],
    *,
    tolerance_sec: float = 300,
    now: Optional[float] = None,
) -> bool:
    """True when ``signature_header`` is a valid Cloudana-Signature for ``raw_body`` under ``secret`` and its
    timestamp is within ``tolerance_sec`` of now (Unix seconds; ``now`` defaults to the clock).

    Pass the body exactly as received, before any JSON parsing. Never raises on bad input.
    """
    if not secret or not signature_header:
        return False
    t: Optional[str] = None
    v1: List[str] = []
    for part in signature_header.split(","):
        key, sep, value = part.partition("=")
        if not sep:
            continue
        key, value = key.strip(), value.strip()
        if key == "t":
            t = value
        elif key == "v1" and _HEX64.match(value):
            v1.append(value.lower())
    if t is None or not _DIGITS.match(t) or not v1:
        return False
    current = time.time() if now is None else now
    if abs(current - int(t)) > tolerance_sec:
        return False
    body = raw_body.encode("utf-8") if isinstance(raw_body, str) else bytes(raw_body)
    want = hmac.new(secret.encode("utf-8"), t.encode("ascii") + b"." + body, hashlib.sha256).hexdigest()
    ok = False
    for sig in v1:
        ok = hmac.compare_digest(want, sig) or ok
    return ok
