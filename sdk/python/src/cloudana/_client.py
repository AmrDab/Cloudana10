from __future__ import annotations

import email.utils
import errno
import http.client
import json
import math
import os
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple, Union, cast

from . import webhooks
from ._errors import CloudanaError
from ._version import __version__
from .types import (
    Account,
    ChargeList,
    CreateDeploymentBody,
    CreatedDeployment,
    CreatedEndpointKey,
    CreatedJob,
    DeploymentDetail,
    DeploymentList,
    DeploymentLogs,
    JobDetail,
    Labels,
    Network,
    Quote,
    SpendCap,
    StartedDeployment,
    StoppedDeployment,
    TemplateList,
    WaitResult,
    WaitTarget,
)

DEFAULT_BASE_URL = "https://api.cloudana.io"

QueryValue = Union[str, int, float, bool, None, Sequence[Union[str, int, float, bool]]]

# Methods a repeat cannot double: network errors on these are retried. POSTs only with an Idempotency-Key.
_REPEATABLE = frozenset({"GET", "HEAD", "OPTIONS", "PUT", "DELETE"})


_LOCAL_HTTP = re.compile(r"^http://(127\.0\.0\.1|localhost|\[::1\])(:|/|$)", re.IGNORECASE)


def parse_base_urls(value: Union[str, Sequence[str]]) -> List[str]:
    """The API origins (a comma-separated string or a list) without trailing slashes. https only; plain http just for
    localhost / 127.0.0.1 / [::1] (the API key travels in every request)."""
    items = value.split(",") if isinstance(value, str) else list(value)
    urls = [u.strip().rstrip("/") for u in items if u.strip()]
    if not urls:
        raise ValueError("base_url is empty")
    for u in urls:
        if not re.match(r"^https://[^/]", u, re.IGNORECASE) and not _LOCAL_HTTP.match(u):
            raise ValueError(f"base_url must be https (got {u}); plain http is allowed only for 127.0.0.1 / localhost")
    return urls


def _not_sent(e: BaseException) -> bool:
    """The connection never carried the request (no DNS, refused, unreachable, bad certificate): safe to send elsewhere."""
    reason = getattr(e, "reason", e)
    if isinstance(reason, (ConnectionRefusedError, socket.gaierror, ssl.SSLCertVerificationError)):
        return True
    return isinstance(reason, OSError) and reason.errno in (errno.EHOSTUNREACH, errno.ENETUNREACH)


def _redirect_error(status: int, location: Optional[str]) -> CloudanaError:
    return CloudanaError(status, "unexpected_redirect", f"The API answered {status} (redirect to {location or 'nowhere'}); redirects are not followed")


class _RefuseRedirects(urllib.request.HTTPRedirectHandler):
    """The API never redirects. urllib's default handler follows a 3xx and keeps the Authorization header, even to
    another host: refuse every redirect instead, before any second request is made."""

    def redirect_request(self, req: urllib.request.Request, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> Optional[urllib.request.Request]:
        fp.close()
        raise _redirect_error(code, newurl)


# Replaces urllib's default HTTPRedirectHandler (build_opener drops a default handler when given a subclass of it).
_OPENER = urllib.request.build_opener(_RefuseRedirects())


def new_idempotency_key() -> str:
    """A random UUID, for an Idempotency-Key."""
    return str(uuid.uuid4())


def _backoff(attempt: int) -> float:
    return float(min(8.0, 0.5 * 2**attempt))


def _parse_retry_after(value: Optional[str]) -> Optional[float]:
    """Retry-After as seconds: delta-seconds or an HTTP date."""
    if value is None:
        return None
    v = value.strip()
    if v.isdigit():
        return float(v)
    try:
        at = email.utils.parsedate_to_datetime(v)
    except (TypeError, ValueError):
        return None
    if at is None:
        return None
    return float(max(0, math.ceil(at.timestamp() - time.time())))


def _query_string(query: Optional[Mapping[str, QueryValue]]) -> str:
    if not query:
        return ""
    pairs: List[Tuple[str, str]] = []
    for k, v in query.items():
        if v is None:
            continue
        items: Iterable[Any] = v if isinstance(v, (list, tuple)) else [v]
        for item in items:
            pairs.append((k, ("true" if item else "false") if isinstance(item, bool) else str(item)))
    s = urllib.parse.urlencode(pairs)
    return f"?{s}" if s else ""


def _quote(id: str) -> str:
    return urllib.parse.quote(id, safe="")


class Cloudana:
    """Client for the Cloudana API (https://api.cloudana.io).

    ``api_key`` defaults to the ``CLOUDANA_API_KEY`` environment variable. Every method returns the API's JSON answer
    as a dict without the envelope's ``status: "success"`` and raises :class:`CloudanaError` on anything else.
    """

    def __init__(
        self,
        api_key: Optional[str] = None,
        *,
        base_url: Union[str, Sequence[str]] = DEFAULT_BASE_URL,
        max_retries: int = 2,
        max_retry_after: float = 60,
        timeout: float = 90,
    ) -> None:
        """
        :param api_key: a developer API key (cld_sk_...). Default: ``CLOUDANA_API_KEY``.
        :param base_url: default https://api.cloudana.io. Several origins (a list or a comma-separated string) fail
            over in order: a network error or a 5xx sends the request to the next one (when it is safe to repeat, or
            the connection never opened) and the client stays on the origin that answered. A 4xx is never sent
            elsewhere. https only; plain http just for localhost.
        :param max_retries: retries after the first attempt (429/503, and network errors on calls that are safe to
            repeat). Default 2.
        :param max_retry_after: a Retry-After longer than this (seconds) is not waited out: the error is raised with
            ``retry_after`` set. Default 60.
        :param timeout: per attempt, in seconds. Default 90 (the server-side wait holds a request up to 60 s).
        """
        self.api_key = api_key if api_key is not None else (os.environ.get("CLOUDANA_API_KEY") or None)
        #: Every origin given, in failover order; ``base_url`` is the one requests go to now.
        self.base_urls = parse_base_urls(base_url)
        self._current = 0
        self.max_retries = max_retries
        self.max_retry_after = max_retry_after
        self.timeout = timeout
        self.account = _Account(self)
        self.network = _Network(self)
        self.templates = _Templates(self)
        self.deployments = _Deployments(self)
        self.jobs = _Jobs(self)
        #: Spend webhook signature checks (the :mod:`cloudana.webhooks` module).
        self.webhooks = webhooks

    @property
    def base_url(self) -> str:
        """The origin requests go to now: the first, or the last one that answered."""
        return self.base_urls[self._current]

    def _fail_over(self, done: int) -> bool:
        if done >= len(self.base_urls) - 1:
            return False
        self._current = (self._current + 1) % len(self.base_urls)
        return True

    def request(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        query: Optional[Mapping[str, QueryValue]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Any API route, e.g. ``request("GET", "/v1/deployments/<id>/keys")``. ``body`` (if not None) is sent as JSON."""
        return self._send(method, path, body, query=query, idempotency_key=idempotency_key)[0]

    def _send(
        self,
        method: str,
        path: str,
        body: Any = None,
        *,
        query: Optional[Mapping[str, QueryValue]] = None,
        idempotency_key: Optional[str] = None,
    ) -> Tuple[Dict[str, Any], int, Mapping[str, str]]:
        method = method.upper()
        if not path.startswith("/"):
            raise ValueError(f'path must start with "/" (e.g. "/v1/account"), got {path!r}')
        rest = path + _query_string(query)
        headers = {"Accept": "application/json", "User-Agent": f"cloudana-python/{__version__}"}
        if self.api_key:
            headers["Authorization"] = f"Bearer {self.api_key}"
        if idempotency_key is not None:
            headers["Idempotency-Key"] = idempotency_key
        # One serialisation for every attempt: an idempotent replay needs the same bytes.
        payload = None if body is None else json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        if payload is not None:
            headers["Content-Type"] = "application/json"
        repeatable = method in _REPEATABLE or idempotency_key is not None

        attempt = 0
        failed_over = 0  # origins left behind in this request
        while True:
            req = urllib.request.Request(self.base_url + rest, data=payload, headers=headers, method=method)
            try:
                with _OPENER.open(req, timeout=self.timeout) as resp:
                    status = resp.status
                    resp_headers = resp.headers
                    raw = resp.read()
            except CloudanaError as e:  # a refused redirect
                e.idempotency_key = idempotency_key
                raise
            except urllib.error.HTTPError as e:
                try:
                    status, resp_headers, raw = e.code, e.headers, e.read()
                finally:
                    e.close()
            except (urllib.error.URLError, http.client.HTTPException, OSError) as e:
                if (repeatable or _not_sent(e)) and self._fail_over(failed_over):
                    failed_over += 1
                    continue
                timed_out = isinstance(e, socket.timeout) or isinstance(getattr(e, "reason", None), socket.timeout)
                err = CloudanaError(
                    0,
                    "timeout" if timed_out else "network_error",
                    f"No answer within {self.timeout} s" if timed_out else f"Request failed: {getattr(e, 'reason', e)}",
                    idempotency_key=idempotency_key,
                )
                if repeatable and attempt < self.max_retries:
                    time.sleep(_backoff(attempt))
                    attempt += 1
                    continue
                raise err from e

            text = raw.decode("utf-8", errors="replace") if raw else ""
            try:
                data: Any = json.loads(text) if text else {}
            except ValueError:
                data = None
            request_id = resp_headers.get("X-Request-Id") if resp_headers is not None else None

            if 300 <= status < 400:  # a 3xx the redirect handler does not cover (300, 304, ...): never followed either
                err = _redirect_error(status, resp_headers.get("Location") if resp_headers is not None else None)
                err.request_id, err.idempotency_key = request_id, idempotency_key
                raise err

            if 200 <= status < 300:
                if not isinstance(data, dict):
                    raise CloudanaError(status, "invalid_response", f"Expected JSON, got: {text[:200]}", request_id=request_id, idempotency_key=idempotency_key)
                if data.get("status") == "success":
                    data = {k: v for k, v in data.items() if k != "status"}
                return data, status, resp_headers

            if status >= 500 and repeatable and self._fail_over(failed_over):
                failed_over += 1
                continue
            err = _to_error(status, resp_headers, data, text, request_id, idempotency_key)
            retryable = (
                status == 429
                or (status == 503 and (err.retry_after is not None or repeatable))
                or (status == 409 and idempotency_key is not None and err.retry_after is not None)  # the same key still in flight
                or (repeatable and status in (500, 502, 504))
            )
            if retryable and attempt < self.max_retries:
                wait = err.retry_after if err.retry_after is not None else _backoff(attempt)
                if wait <= self.max_retry_after:
                    time.sleep(wait)
                    attempt += 1
                    continue
            raise err


def _to_error(status: int, headers: Optional[Mapping[str, str]], data: Any, text: str, request_id: Optional[str], idempotency_key: Optional[str]) -> CloudanaError:
    err = data.get("error") if isinstance(data, dict) else None
    err = err if isinstance(err, dict) else {}
    details = err.get("details")
    retry_after = _parse_retry_after(headers.get("Retry-After") if headers is not None else None)
    if retry_after is None and isinstance(details, dict) and isinstance(details.get("retryAfterSec"), (int, float)):
        retry_after = float(details["retryAfterSec"])
    code = err.get("code")
    message = err.get("message")
    return CloudanaError(
        status,
        code if isinstance(code, str) else f"http_{status}",
        message if isinstance(message, str) else f"HTTP {status}" + (f": {text[:200]}" if text else ""),
        details=details,
        retry_after=retry_after,
        request_id=request_id,
        idempotency_key=idempotency_key,
    )


def _replayed(headers: Mapping[str, str]) -> bool:
    return headers.get("Idempotent-Replayed") == "true"


class _Resource:
    def __init__(self, client: Cloudana) -> None:
        self._c = client


class _Account(_Resource):
    def get(self) -> Account:
        """Spendable and held credits (needs the ``read`` scope)."""
        return cast(Account, self._c.request("GET", "/v1/account"))

    def spend_cap(self) -> SpendCap:
        """The account's monthly hosting cap and month-to-date spend (needs ``read``). A key can read it, never change it."""
        return cast(SpendCap, self._c.request("GET", "/v1/account/spend-cap"))

    def charges(self, *, limit: Optional[int] = None, offset: Optional[int] = None) -> ChargeList:
        """What the account has been charged, newest first: hosting bills and captured job fees (needs ``read``).
        Page with ``limit`` (1-200, default 50) and ``offset``."""
        return cast(ChargeList, self._c.request("GET", "/v1/account/charges", query={"limit": limit, "offset": offset}))


class _Network(_Resource):
    def get(self) -> Network:
        """Public: nodes, regions, the price table and the job quote."""
        return cast(Network, self._c.request("GET", "/v1/network"))


class _Templates(_Resource):
    def list(self) -> TemplateList:
        """Public: curated templates grouped by category."""
        return cast(TemplateList, self._c.request("GET", "/v1/templates"))


class _Deployments(_Resource):
    def quote(self, body: CreateDeploymentBody) -> Quote:
        """Price and check a create body without holding anything (needs ``read``)."""
        return cast(Quote, self._c.request("POST", "/v1/quote", body))

    def create(self, body: CreateDeploymentBody, *, idempotency_key: Optional[str] = None) -> CreatedDeployment:
        """Create a deployment (needs ``deployments``); holds the first hour.

        Always sends an Idempotency-Key (a new UUID unless you pass one) and returns it as ``idempotencyKey``: call
        again with the same key and body to retry without paying twice. A raised CloudanaError carries it as
        ``idempotency_key`` too.
        """
        key = idempotency_key if idempotency_key is not None else new_idempotency_key()
        data, _, headers = self._c._send("POST", "/v1/deployments", body, idempotency_key=key)
        return cast(CreatedDeployment, {**data, "idempotencyKey": key, "idempotentReplayed": _replayed(headers)})

    def get(self, id: str) -> DeploymentDetail:
        """One deployment with its newest 50 events."""
        return cast(DeploymentDetail, self._c.request("GET", f"/v1/deployments/{_quote(id)}"))

    def list(self, *, labels: Optional[Mapping[str, str]] = None) -> DeploymentList:
        """Your newest 100 deployments; with ``labels``, only those carrying all of them."""
        label = [f"{k}={v}" for k, v in (labels or {}).items()]
        return cast(DeploymentList, self._c.request("GET", "/v1/deployments", query={"label": label}))

    def wait(self, id: str, *, for_: WaitTarget = "running", timeout_sec: float = 300) -> WaitResult:
        """Wait until the deployment reaches ``for_``, ends in a state that will not reach it (outcome "terminal"), or
        ``timeout_sec`` passes (outcome "timeout"). Calls the server-side wait (at most 60 s each) in a loop."""
        deadline = time.monotonic() + timeout_sec
        while True:
            timeout = max(1, min(60, math.ceil(deadline - time.monotonic())))
            r = cast(
                WaitResult,
                self._c.request("GET", f"/v1/deployments/{_quote(id)}/wait", query={"for": for_, "timeout": timeout}),
            )
            if r["outcome"] != "timeout" or time.monotonic() >= deadline:
                return r

    def logs(self, id: str, *, tail: Optional[int] = None) -> DeploymentLogs:
        """The last log lines, read live from the node (1-1,000; default 200). Not for static sites."""
        return cast(DeploymentLogs, self._c.request("GET", f"/v1/deployments/{_quote(id)}/logs", query={"tail": tail}))

    def stop(self, id: str, *, purge: bool = False) -> StoppedDeployment:
        """Stop now: billing ends. ``purge`` also deletes a kept volume."""
        return cast(StoppedDeployment, self._c.request("DELETE", f"/v1/deployments/{_quote(id)}", query={"purge": "1" if purge else None}))

    def start(self, id: str, *, idempotency_key: Optional[str] = None) -> StartedDeployment:
        """Start a stopped deployment again; holds the first hour. Sends an Idempotency-Key like :meth:`create`."""
        key = idempotency_key if idempotency_key is not None else new_idempotency_key()
        data, _, headers = self._c._send("POST", f"/v1/deployments/{_quote(id)}/start", idempotency_key=key)
        return cast(StartedDeployment, {**data, "idempotencyKey": key, "idempotentReplayed": _replayed(headers)})

    def set_labels(self, id: str, labels: Mapping[str, str]) -> Labels:
        """Replace all labels (``{}`` removes them)."""
        return cast(Labels, self._c.request("PUT", f"/v1/deployments/{_quote(id)}/labels", {"labels": dict(labels)}))

    def create_endpoint_key(self, id: str, name: str) -> CreatedEndpointKey:
        """A visitor key for an endpoint with auth "key"; ``["key"]["key"]`` is shown once."""
        return cast(CreatedEndpointKey, self._c.request("POST", f"/v1/deployments/{_quote(id)}/keys", {"name": name}))


class _Jobs(_Resource):
    def create(self, body: Mapping[str, Any], *, idempotency_key: Optional[str] = None) -> CreatedJob:
        """Queue a compute job (needs ``jobs``); holds its price. Sends an Idempotency-Key like deployments.create."""
        key = idempotency_key if idempotency_key is not None else new_idempotency_key()
        data, _, headers = self._c._send("POST", "/v1/jobs", dict(body), idempotency_key=key)
        return cast(CreatedJob, {**data, "idempotencyKey": key, "idempotentReplayed": _replayed(headers)})

    def get(self, id: str) -> JobDetail:
        """One job; ``result`` once it is done."""
        return cast(JobDetail, self._c.request("GET", f"/v1/jobs/{_quote(id)}"))

    def cancel(self, id: str) -> JobDetail:
        """Withdraw a job no node has started yet (needs ``jobs``): it fails and its hold is released. Safe to repeat; 409 once a node has it."""
        return cast(JobDetail, self._c.request("POST", f"/v1/jobs/{_quote(id)}/cancel"))
