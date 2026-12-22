from __future__ import annotations

import json
import os
import re
import socket
import threading
import unittest
import urllib.error
import uuid
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Dict, List
from unittest import mock
from urllib.parse import parse_qs, urlparse

from _fakes import Call, FakeUrlopen, Reply, failure, success

import cloudana._client
from cloudana import Cloudana, CloudanaError

DEP_ID = "3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e"
UUID_V4 = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
BODY = {"name": "web", "kind": "container", "spec": {"image": "nginx:alpine", "ports": [{"container": 80}], "cpu": 500, "memMb": 512, "storageMb": 1024}}
CREATED = {"id": DEP_ID, "priceUcldPerHour": 55500, "priceUsdPerHour": 0.00555, "usdPerCld": 0.1, "deploymentStatus": "queued"}


def api_key() -> str:
    return f"test-{uuid.uuid4()}"


def dep(status: str) -> dict:
    return {"id": DEP_ID, "name": "web", "kind": "container", "status": status, "labels": {}}


class Base(unittest.TestCase):
    """Patches the client's opener with a FakeUrlopen and time.sleep with a recorder."""

    def fake(self, *replies) -> FakeUrlopen:
        f = FakeUrlopen(*replies)
        p = mock.patch.object(cloudana._client._OPENER, "open", f)
        p.start()
        self.addCleanup(p.stop)
        return f

    def setUp(self) -> None:
        self.slept: List[float] = []
        p = mock.patch("cloudana._client.time.sleep", side_effect=lambda s: self.slept.append(s))
        p.start()
        self.addCleanup(p.stop)
        env = mock.patch.dict(os.environ, {}, clear=False)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop("CLOUDANA_API_KEY", None)


def path_of(call: Call) -> str:
    u = urlparse(call.url)
    return u.path + (f"?{u.query}" if u.query else "")


class RequestBuilding(Base):
    def test_get_with_key_strips_envelope(self) -> None:
        key = api_key()
        f = self.fake(success({"address": "0xabc", "balanceUcld": 10, "heldUcld": 2}))
        self.assertEqual(Cloudana(key).account.get(), {"address": "0xabc", "balanceUcld": 10, "heldUcld": 2})
        c = f.calls[0]
        self.assertEqual((c.method, c.url, c.body), ("GET", "https://api.cloudana.io/v1/account", None))
        self.assertEqual(c.headers["authorization"], f"Bearer {key}")
        self.assertNotIn("content-type", c.headers)
        self.assertTrue(c.headers["user-agent"].startswith("cloudana-python/"))
        self.assertEqual(c.timeout, 90)

    def test_base_url_without_trailing_slash(self) -> None:
        f = self.fake(success({"monthlyCapUcld": None}))
        Cloudana(api_key(), base_url="http://127.0.0.1:7002/").account.spend_cap()
        self.assertEqual(f.calls[0].url, "http://127.0.0.1:7002/v1/account/spend-cap")

    def test_charges_pages_with_limit_and_offset(self) -> None:
        page = {"charges": [], "pagination": {"total": 0, "limit": 10, "offset": 20, "hasMore": False}}
        f = self.fake(success(page), success(page))
        r = Cloudana(api_key()).account.charges(limit=10, offset=20)
        self.assertEqual(r["pagination"]["total"], 0)
        self.assertEqual((f.calls[0].method, f.calls[0].url), ("GET", "https://api.cloudana.io/v1/account/charges?limit=10&offset=20"))
        Cloudana(api_key()).account.charges()
        self.assertEqual(f.calls[1].url, "https://api.cloudana.io/v1/account/charges")

    def test_typed_methods(self) -> None:
        f = self.fake(
            success({"nodesOnline": 1}),
            success({"data": []}),
            success({"pricePerHourUcld": 1}),
            success({"deployment": dep("running"), "events": []}),
            success({"deployments": []}),
            success({"logs": "", "tail": 50}),
            success({"deploymentStatus": "stopped"}),
            success({"deploymentStatus": "stopped"}),
            success({"labels": {"env": "prod"}}),
            success({"key": {"id": "k", "key": "x"}}, 201),
            success({"job": {"id": "j1"}}),
            success({"job": {"id": "j1", "status": "failed"}}),
            success({"keys": []}),
        )
        c = Cloudana(api_key())
        c.network.get()
        c.templates.list()
        c.deployments.quote(BODY)
        c.deployments.get(DEP_ID)
        c.deployments.list(labels={"env": "prod", "team": "ml"})
        c.deployments.logs(DEP_ID, tail=50)
        c.deployments.stop(DEP_ID)
        c.deployments.stop(DEP_ID, purge=True)
        c.deployments.set_labels(DEP_ID, {"env": "prod"})
        c.deployments.create_endpoint_key(DEP_ID, "client-1")
        c.jobs.get("j1")
        c.jobs.cancel("j1")
        c.request("GET", f"/v1/deployments/{DEP_ID}/keys")
        seen = [f"{x.method} {path_of(x)}" + (f" {x.body}" if x.body else "") for x in f.calls]
        self.assertEqual(
            seen,
            [
                "GET /v1/network",
                "GET /v1/templates",
                f"POST /v1/quote {json.dumps(BODY, separators=(',', ':'))}",
                f"GET /v1/deployments/{DEP_ID}",
                "GET /v1/deployments?label=env%3Dprod&label=team%3Dml",
                f"GET /v1/deployments/{DEP_ID}/logs?tail=50",
                f"DELETE /v1/deployments/{DEP_ID}",
                f"DELETE /v1/deployments/{DEP_ID}?purge=1",
                f'PUT /v1/deployments/{DEP_ID}/labels {{"labels":{{"env":"prod"}}}}',
                f'POST /v1/deployments/{DEP_ID}/keys {{"name":"client-1"}}',
                "GET /v1/jobs/j1",
                "POST /v1/jobs/j1/cancel",
                f"GET /v1/deployments/{DEP_ID}/keys",
            ],
        )
        self.assertEqual(f.calls[2].headers["content-type"], "application/json")

    def test_encodes_ids_and_refuses_relative_paths(self) -> None:
        f = self.fake(success({"deployment": {}, "events": []}))
        c = Cloudana(api_key())
        c.deployments.get("a/../b")
        self.assertEqual(f.calls[0].url, "https://api.cloudana.io/v1/deployments/a%2F..%2Fb")
        with self.assertRaises(ValueError):
            c.request("GET", "v1/account")


class AuthHeader(Base):
    def test_reads_environment(self) -> None:
        key = api_key()
        os.environ["CLOUDANA_API_KEY"] = key
        f = self.fake(success({}))
        Cloudana().account.get()
        self.assertEqual(f.calls[0].headers["authorization"], f"Bearer {key}")

    def test_argument_beats_environment(self) -> None:
        os.environ["CLOUDANA_API_KEY"] = api_key()
        key = api_key()
        f = self.fake(success({}))
        Cloudana(key).account.get()
        self.assertEqual(f.calls[0].headers["authorization"], f"Bearer {key}")

    def test_no_key_no_header(self) -> None:
        f = self.fake(success({"nodesOnline": 0}))
        Cloudana().network.get()
        self.assertNotIn("authorization", f.calls[0].headers)


class IdempotencyKeys(Base):
    def test_generates_and_returns_a_key(self) -> None:
        f = self.fake(success(CREATED, 201))
        r = Cloudana(api_key()).deployments.create(BODY)
        self.assertRegex(r["idempotencyKey"], UUID_V4)
        self.assertEqual(f.calls[0].headers["idempotency-key"], r["idempotencyKey"])
        self.assertEqual({k: r[k] for k in CREATED}, CREATED)
        self.assertFalse(r["idempotentReplayed"])

    def test_new_key_per_call(self) -> None:
        self.fake(success(CREATED, 201), success(CREATED, 201))
        c = Cloudana(api_key())
        self.assertNotEqual(c.deployments.create(BODY)["idempotencyKey"], c.deployments.create(BODY)["idempotencyKey"])

    def test_reuses_given_key_and_reports_replay(self) -> None:
        f = self.fake(success(CREATED, 201, {"Idempotent-Replayed": "true"}))
        r = Cloudana(api_key()).deployments.create(BODY, idempotency_key="web-v1")
        self.assertEqual(f.calls[0].headers["idempotency-key"], "web-v1")
        self.assertEqual((r["idempotencyKey"], r["idempotentReplayed"]), ("web-v1", True))

    def test_retries_network_error_with_same_key_and_bytes(self) -> None:
        f = self.fake(urllib.error.URLError(ConnectionResetError("reset")), success(CREATED, 201))
        r = Cloudana(api_key()).deployments.create(BODY)
        self.assertEqual(len(f.calls), 2)
        self.assertEqual(f.calls[1].headers["idempotency-key"], f.calls[0].headers["idempotency-key"])
        self.assertEqual(f.calls[1].body, f.calls[0].body)
        self.assertEqual(r["id"], DEP_ID)

    def test_error_carries_the_key(self) -> None:
        f = self.fake(*[urllib.error.URLError(ConnectionRefusedError("refused")) for _ in range(3)])
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).deployments.create(BODY)
        self.assertEqual((cm.exception.status, cm.exception.code), (0, "network_error"))
        self.assertEqual(cm.exception.idempotency_key, f.calls[0].headers["idempotency-key"])
        self.assertEqual(len(f.calls), 3)

    def test_start_and_jobs_send_keys(self) -> None:
        f = self.fake(success({"deploymentStatus": "assigned"}), success({"jobId": "j", "priceUcld": 1001, "balanceUcld": 5}))
        c = Cloudana(api_key())
        s = c.deployments.start(DEP_ID)
        j = c.jobs.create({"workType": "matmul", "n": 8, "matrixA": [1] * 64, "matrixB": [2] * 64})
        self.assertEqual((f.calls[0].method, path_of(f.calls[0]), f.calls[0].body), ("POST", f"/v1/deployments/{DEP_ID}/start", None))
        self.assertEqual(f.calls[0].headers["idempotency-key"], s["idempotencyKey"])
        self.assertEqual(f.calls[1].headers["idempotency-key"], j["idempotencyKey"])
        self.assertRegex(s["idempotencyKey"], UUID_V4)

    def test_waits_out_in_flight_409(self) -> None:
        f = self.fake(failure(409, "conflict", "still in progress", {"Retry-After": "1"}), success(CREATED, 201))
        Cloudana(api_key()).deployments.create(BODY)
        self.assertEqual(len(f.calls), 2)
        self.assertEqual(self.slept, [1.0])


class Retries(Base):
    def test_429_honours_retry_after(self) -> None:
        f = self.fake(failure(429, "rate_limited", "Too many requests", {"Retry-After": "7"}, {"retryAfterSec": 7}), success({"balanceUcld": 1}))
        self.assertEqual(Cloudana(api_key()).account.get(), {"balanceUcld": 1})
        self.assertEqual(self.slept, [7.0])
        self.assertEqual(len(f.calls), 2)

    def test_429_retried_on_post_without_key(self) -> None:
        f = self.fake(failure(429, "rate_limited", "Too many requests", {"Retry-After": "1"}), success({}))
        Cloudana(api_key()).request("POST", "/v1/deployments/x/report")
        self.assertEqual(len(f.calls), 2)

    def test_503_honours_retry_after(self) -> None:
        f = self.fake(failure(503, "service_unavailable", "store unreadable", {"Retry-After": "5"}), success({}))
        Cloudana(api_key()).account.get()
        self.assertEqual(self.slept, [5.0])
        self.assertEqual(len(f.calls), 2)

    def test_gives_up_after_max_retries(self) -> None:
        f = self.fake(*[failure(429, "rate_limited", "Too many requests", {"Retry-After": "1"}) for _ in range(3)])
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).account.get()
        self.assertEqual((cm.exception.status, cm.exception.code, cm.exception.retry_after), (429, "rate_limited", 1.0))
        self.assertEqual(len(f.calls), 3)

    def test_long_retry_after_is_not_waited(self) -> None:
        f = self.fake(failure(429, "rate_limited", "Too many requests", {"Retry-After": "3600"}))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key(), max_retry_after=60).account.get()
        self.assertEqual(cm.exception.retry_after, 3600.0)
        self.assertEqual((len(f.calls), self.slept), (1, []))

    def test_network_errors_retried_on_get_not_on_post_without_key(self) -> None:
        f = self.fake(urllib.error.URLError(ConnectionResetError("reset")), success({"nodesOnline": 3}))
        self.assertEqual(Cloudana().network.get(), {"nodesOnline": 3})
        self.assertEqual(len(f.calls), 2)

        f = self.fake(urllib.error.URLError(ConnectionResetError("reset")), success({}))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).request("POST", "/v1/deployments/x/report", {})
        self.assertEqual(cm.exception.code, "network_error")
        self.assertEqual(len(f.calls), 1)

    def test_5xx_retried_only_when_safe(self) -> None:
        f = self.fake(failure(502, "upstream_failed", "node did not answer"), success({"logs": "ok"}))
        Cloudana(api_key()).deployments.logs(DEP_ID)
        self.assertEqual(len(f.calls), 2)

        f = self.fake(failure(500, "internal", "boom"))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).request("POST", "/v1/deployments/x/report")
        self.assertEqual(cm.exception.status, 500)
        self.assertEqual(len(f.calls), 1)

    def test_4xx_never_retried(self) -> None:
        f = self.fake(failure(422, "unprocessable", "Insufficient credits"))
        with self.assertRaises(CloudanaError):
            Cloudana(api_key()).deployments.create(BODY)
        self.assertEqual(len(f.calls), 1)

    def test_max_retries_zero(self) -> None:
        f = self.fake(failure(429, "rate_limited", "Too many requests", {"Retry-After": "1"}))
        with self.assertRaises(CloudanaError):
            Cloudana(api_key(), max_retries=0).account.get()
        self.assertEqual(len(f.calls), 1)


class ErrorMapping(Base):
    def test_envelope(self) -> None:
        self.fake(failure(404, "not_found", "deployment not found", {"X-Request-Id": "req-1"}))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).deployments.get(DEP_ID)
        e = cm.exception
        self.assertEqual((e.status, e.code, e.message, e.request_id, e.retry_after), (404, "not_found", "deployment not found", "req-1", None))
        self.assertEqual(str(e), "deployment not found")

    def test_details(self) -> None:
        issues = [{"path": ["spec", "ports"], "message": "Required"}]
        self.fake(failure(400, "validation_failed", "spec.ports: Required", details=issues))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key()).deployments.quote(BODY)
        self.assertEqual((cm.exception.code, cm.exception.details), ("validation_failed", issues))

    def test_retry_after_from_details(self) -> None:
        self.fake(failure(429, "rate_limited", "Too many requests", details={"retryAfterSec": 60}))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key(), max_retries=0).account.get()
        self.assertEqual(cm.exception.retry_after, 60.0)

    def test_non_json_answer(self) -> None:
        self.fake(Reply(502, b"<html>Bad gateway</html>"))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key(), max_retries=0).account.get()
        self.assertEqual((cm.exception.status, cm.exception.code), (502, "http_502"))

    def test_timeout(self) -> None:
        self.fake(urllib.error.URLError(socket.timeout("timed out")))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key(), max_retries=0).account.get()
        self.assertEqual((cm.exception.status, cm.exception.code), (0, "timeout"))


class Redirects(Base):
    def test_3xx_without_location_handling_is_refused(self) -> None:
        f = self.fake(Reply(304, b""), Reply(300, b"", {"Location": "https://elsewhere.example/"}))
        c = Cloudana(api_key())
        for want in (304, 300):
            with self.assertRaises(CloudanaError) as cm:
                c.account.get()
            self.assertEqual((cm.exception.status, cm.exception.code), (want, "unexpected_redirect"))
        self.assertEqual(len(f.calls), 2)  # never retried

    def test_302_to_another_host_is_not_followed_and_gets_no_key(self) -> None:
        """Real sockets and the real opener: the API host answers 302 to a second host, which must see nothing."""
        seen: Dict[str, List[Dict[str, str]]] = {"api": [], "other": []}

        def server(name: str, location: str = "") -> HTTPServer:
            class Handler(BaseHTTPRequestHandler):
                def _answer(self) -> None:
                    seen[name].append({k.lower(): v for k, v in self.headers.items()})
                    self.rfile.read(int(self.headers.get("Content-Length") or 0))  # read the body before answering
                    if location:
                        self.send_response(302)
                        self.send_header("Location", location)
                    else:
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", "2")
                    self.end_headers()
                    self.wfile.write(b"{}")

                do_GET = do_POST = _answer

                def log_message(self, *args: object) -> None:
                    pass

            srv = HTTPServer(("127.0.0.1", 0), Handler)
            threading.Thread(target=srv.serve_forever, daemon=True).start()
            self.addCleanup(srv.server_close)
            self.addCleanup(srv.shutdown)
            return srv

        other = server("other")
        api = server("api", location=f"http://localhost:{other.server_address[1]}/v1/account")
        key = api_key()
        c = Cloudana(key, base_url=f"http://127.0.0.1:{api.server_address[1]}")
        for call in (lambda: c.account.get(), lambda: c.deployments.create(BODY)):
            with self.assertRaises(CloudanaError) as cm:
                call()
            self.assertEqual((cm.exception.status, cm.exception.code), (302, "unexpected_redirect"))
        self.assertIsNotNone(cm.exception.idempotency_key)
        self.assertEqual(len(seen["api"]), 2)
        self.assertEqual(seen["api"][0]["authorization"], f"Bearer {key}")
        self.assertEqual(seen["other"], [])


class Wait(Base):
    def setUp(self) -> None:
        super().setUp()
        self.clock = 1000.0
        p = mock.patch("cloudana._client.time.monotonic", side_effect=lambda: self.clock)
        p.start()
        self.addCleanup(p.stop)

    def held(self, call: Call) -> Reply:
        """A server wait that holds for its timeout (advancing the clock) and answers timeout."""
        self.clock += float(parse_qs(urlparse(call.url).query)["timeout"][0])
        return success({"reached": False, "outcome": "timeout", "deployment": dep("queued")})

    def timeouts(self, f: FakeUrlopen) -> List[str]:
        return [parse_qs(urlparse(x.url).query)["timeout"][0] for x in f.calls]

    def test_loops_until_reached(self) -> None:
        f = self.fake(self.held, self.held, success({"reached": True, "outcome": "reached", "deployment": dep("running")}))
        r = Cloudana(api_key()).deployments.wait(DEP_ID, for_="running", timeout_sec=300)
        self.assertEqual((r["reached"], r["outcome"]), (True, "reached"))
        self.assertEqual([urlparse(x.url).query for x in f.calls], ["for=running&timeout=60"] * 3)

    def test_asks_for_time_left_and_returns_timeout(self) -> None:
        f = self.fake(self.held, self.held, self.held)
        r = Cloudana(api_key()).deployments.wait(DEP_ID, for_="stopped", timeout_sec=130)
        self.assertEqual(r["outcome"], "timeout")
        self.assertEqual(self.timeouts(f), ["60", "60", "10"])
        self.assertEqual(parse_qs(urlparse(f.calls[0].url).query)["for"], ["stopped"])

    def test_terminal_returns_at_once(self) -> None:
        f = self.fake(success({"reached": False, "outcome": "terminal", "deployment": dep("failed")}))
        r = Cloudana(api_key()).deployments.wait(DEP_ID)
        self.assertEqual(r["outcome"], "terminal")
        self.assertEqual(len(f.calls), 1)
        self.assertEqual(parse_qs(urlparse(f.calls[0].url).query)["for"], ["running"])

    def test_short_timeout(self) -> None:
        f = self.fake(self.held)
        Cloudana(api_key()).deployments.wait(DEP_ID, timeout_sec=5)
        self.assertEqual(self.timeouts(f), ["5"])


class SeveralBaseUrls(Base):
    A = "https://api-a.test"
    B = "https://api-b.test"

    @staticmethod
    def refused() -> urllib.error.URLError:
        return urllib.error.URLError(ConnectionRefusedError("refused"))

    def test_network_error_or_5xx_moves_on_without_waiting_and_sticks(self) -> None:
        f = self.fake(self.refused(), success({"deployments": []}), success({"deployments": []}))
        c = Cloudana(api_key(), base_url=f"{self.A}, {self.B}/")
        self.assertEqual(c.base_urls, [self.A, self.B])
        c.deployments.list()
        c.deployments.list()
        self.assertEqual([x.url for x in f.calls], [f"{self.A}/v1/deployments", f"{self.B}/v1/deployments", f"{self.B}/v1/deployments"])
        self.assertEqual(c.base_url, self.B)
        self.assertEqual(self.slept, [])

        g = self.fake(failure(502, "bad_gateway", "down"), success({"deployments": []}))
        Cloudana(api_key(), base_url=[self.A, self.B]).deployments.list()
        self.assertEqual([x.url for x in g.calls], [f"{self.A}/v1/deployments", f"{self.B}/v1/deployments"])

    def test_4xx_is_never_sent_elsewhere(self) -> None:
        f = self.fake(failure(404, "not_found", "no such deployment"))
        with self.assertRaises(CloudanaError) as cm:
            Cloudana(api_key(), base_url=[self.A, self.B]).deployments.get(DEP_ID)
        self.assertEqual(cm.exception.status, 404)
        self.assertEqual(len(f.calls), 1)

    def test_unkeyed_post_stays_unless_the_connection_never_opened(self) -> None:
        f = self.fake(urllib.error.URLError(ConnectionResetError("reset")))
        with self.assertRaises(CloudanaError):
            Cloudana(api_key(), base_url=[self.A, self.B]).request("POST", "/v1/quote", BODY)
        self.assertEqual(len(f.calls), 1)

        g = self.fake(failure(500, "internal", "boom"))
        with self.assertRaises(CloudanaError):
            Cloudana(api_key(), base_url=[self.A, self.B]).request("POST", "/v1/quote", BODY)
        self.assertEqual(len(g.calls), 1)

        h = self.fake(self.refused(), success({"pricePerHourUcld": 1}))
        Cloudana(api_key(), base_url=[self.A, self.B]).request("POST", "/v1/quote", BODY)
        self.assertEqual([x.url for x in h.calls], [f"{self.A}/v1/quote", f"{self.B}/v1/quote"])

    def test_https_only_plain_http_for_localhost(self) -> None:
        with self.assertRaisesRegex(ValueError, "must be https"):
            Cloudana(api_key(), base_url="http://api.example.com")
        with self.assertRaisesRegex(ValueError, "must be https"):
            Cloudana(api_key(), base_url=[self.A, "http://b.example.com"])
        with self.assertRaisesRegex(ValueError, "empty"):
            Cloudana(api_key(), base_url=" , ")
        self.assertEqual(Cloudana(api_key(), base_url="http://localhost:7002,http://[::1]:7002").base_urls, ["http://localhost:7002", "http://[::1]:7002"])


if __name__ == "__main__":
    unittest.main()
