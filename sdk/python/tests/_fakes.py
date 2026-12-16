"""A stand-in for urllib.request.urlopen that records each request and answers from a queue."""

from __future__ import annotations

import io
import json
import sys
import urllib.error
import urllib.request
from email.message import Message
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Union

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))


class Call:
    def __init__(self, req: urllib.request.Request, timeout: Optional[float]) -> None:
        self.url: str = req.full_url
        self.method: str = req.get_method()
        self.headers: Dict[str, str] = {k.lower(): v for k, v in req.header_items()}
        data = req.data
        self.body: Optional[str] = data.decode("utf-8") if isinstance(data, bytes) else None
        self.timeout = timeout


class _Response:
    def __init__(self, status: int, body: bytes, headers: Message) -> None:
        self.status = status
        self.headers = headers
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "_Response":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None


class Reply:
    def __init__(self, status: int, body: Union[bytes, str, Dict[str, Any]], headers: Optional[Dict[str, str]] = None) -> None:
        self.status = status
        self.body = body if isinstance(body, bytes) else (body.encode() if isinstance(body, str) else json.dumps(body).encode())
        self.headers = Message()
        self.headers["Content-Type"] = "application/json"
        for k, v in (headers or {}).items():
            self.headers[k] = v


def success(data: Dict[str, Any], status: int = 200, headers: Optional[Dict[str, str]] = None) -> Reply:
    return Reply(status, {"status": "success", **data}, headers)


def failure(status: int, code: str, message: str, headers: Optional[Dict[str, str]] = None, details: Any = None) -> Reply:
    err: Dict[str, Any] = {"code": code, "message": message}
    if details is not None:
        err["details"] = details
    return Reply(status, {"status": "error", "error": err}, headers)


Item = Union[Reply, BaseException, Callable[[Call], Reply]]


class FakeUrlopen:
    def __init__(self, *replies: Item) -> None:
        self.replies: List[Item] = list(replies)
        self.calls: List[Call] = []

    def __call__(self, req: urllib.request.Request, timeout: Optional[float] = None) -> _Response:
        call = Call(req, timeout)
        self.calls.append(call)
        if not self.replies:
            raise AssertionError("FakeUrlopen: no reply queued")
        r = self.replies.pop(0)
        if isinstance(r, BaseException):
            raise r
        if not isinstance(r, Reply):
            r = r(call)
        if 200 <= r.status < 300:
            return _Response(r.status, r.body, r.headers)
        raise urllib.error.HTTPError(call.url, r.status, "error", r.headers, io.BytesIO(r.body))
