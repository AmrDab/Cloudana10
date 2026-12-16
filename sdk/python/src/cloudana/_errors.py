from __future__ import annotations

from typing import Any, Optional


class CloudanaError(Exception):
    """Every failure the client raises.

    API errors carry the HTTP ``status`` and the API's own ``code`` (``validation_failed``, ``unauthorized``,
    ``forbidden``, ``not_found``, ``conflict``, ``unprocessable``, ``rate_limited``, ...): branch on ``code``, not on
    ``message``. A request that got no answer has status 0 and code ``network_error`` or ``timeout``.
    """

    def __init__(
        self,
        status: int,
        code: str,
        message: str,
        *,
        details: Any = None,
        retry_after: Optional[float] = None,
        request_id: Optional[str] = None,
        idempotency_key: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        #: HTTP status; 0 when no answer arrived.
        self.status = status
        #: The API's error code, or ``network_error`` / ``timeout`` / ``invalid_response``.
        self.code = code
        self.message = message
        #: The API's ``error.details``, when it sent any.
        self.details = details
        #: Seconds to wait before retrying (Retry-After), when the API sent one.
        self.retry_after = retry_after
        #: The API's X-Request-Id, for support.
        self.request_id = request_id
        #: The Idempotency-Key the request carried: retry with it to repeat the same request safely.
        self.idempotency_key = idempotency_key

    def __repr__(self) -> str:
        return f"CloudanaError(status={self.status!r}, code={self.code!r}, message={self.message!r})"
