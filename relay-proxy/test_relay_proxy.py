"""python3 -m unittest -v  (from relay-proxy/)"""
import http.client
import json
import os
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import relay_proxy

IPHONE = {"versions": {"serial_number": "F00REALSERIAL", "unique_device_id": "a" * 40, "hardware_version": "iPhone9,3",
                       "software_name": "iPhone OS", "software_version": "15.8", "software_build_id": "19H370"}}


class FakeRelay(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    calls = []

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        FakeRelay.calls.append({"path": self.path, "headers": dict(self.headers), "body": body})
        command = self.path.rsplit("/", 1)[-1]
        if command == "get-version-info":
            out, status = json.dumps(IPHONE).encode(), 200
        elif command == "get-validation-data":
            out, status = b'{"data":"dmFsaWRhdGlvbg=="}', 200
        else:
            out, status = b'{"error":"unauthorized"}', 401
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass


def serve(handler):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class RelayProxyTest(unittest.TestCase):
    def setUp(self):
        FakeRelay.calls = []
        self.relay = serve(FakeRelay)
        self.dir = tempfile.mkdtemp()
        self.registry = os.path.join(self.dir, "registry.json")
        self.start(STAGE="rewrite")

    def start(self, **env):
        if getattr(self, "proxy", None):
            self.proxy.shutdown()
            self.proxy.server_close()
        cfg = relay_proxy.Config({"UPSTREAM": f"http://127.0.0.1:{self.relay.server_port}", "ALLOWED_CODES": "CODE-1, CODE-2",
                                  "REGISTRY_PATH": self.registry, **env})
        self.proxy = serve(relay_proxy.make_handler(cfg))

    def tearDown(self):
        for srv in (self.proxy, self.relay):
            srv.shutdown()
            srv.server_close()

    def post(self, command, code="CODE-1", app=False, body=b""):
        # http.client sends only the headers given: the engine's client sends no User-Agent or Content-Type.
        headers = {"Authorization": f"Bearer {code}", "Content-Length": str(len(body))}
        if app:
            headers.update({"User-Agent": "Dart/3.5 (dart:io)", "Content-Type": "application/json"})
        conn = http.client.HTTPConnection("127.0.0.1", self.proxy.server_port, timeout=10)
        conn.putrequest("POST", f"/api/v1/bridge/{command}", skip_host=False, skip_accept_encoding=True)
        for k, v in headers.items():
            conn.putheader(k, v)
        conn.endheaders(body)
        r = conn.getresponse()
        out = (r.status, r.read())
        conn.close()
        return out

    def test_engine_gets_a_stable_mac_identity(self):
        status, body = self.post("get-version-info")
        self.assertEqual(status, 200)
        v = json.loads(body)["versions"]
        self.assertEqual(len(v["serial_number"]), 12)
        self.assertTrue(v["serial_number"].startswith("C02"))
        self.assertEqual(v["serial_number"][-4:] in relay_proxy.IMAC13_1_MODELS, True)
        self.assertNotEqual(v["unique_device_id"], IPHONE["versions"]["unique_device_id"])
        for k in ("hardware_version", "software_name", "software_version", "software_build_id"):
            self.assertEqual(v[k], IPHONE["versions"][k])
        reg = json.load(open(self.registry))
        entry = reg["a" * 40]
        self.assertEqual(entry["real_serial"], "F00REALSERIAL")
        self.assertEqual(entry["hardware_version"], "iPhone9,3")
        self.assertEqual((entry["hybrid_serial"], entry["hybrid_udid"]), (v["serial_number"], v["unique_device_id"]))
        # Same identity every time, and after a restart.
        self.start()
        self.assertEqual(json.loads(self.post("get-version-info")[1])["versions"], v)

    def test_existing_registry_is_used_and_kept(self):
        existing = {"a" * 40: {"hybrid_serial": "C02ABCDEDNCT", "hybrid_udid": "U-1", "real_serial": "x",
                               "hardware_version": "y", "created": "2026-10-01 00:00:00"},
                    "old-device-retired": {"hybrid_serial": "C02ZZZZZF8QM", "hybrid_udid": "U-0", "retired": "2026-11-01"}}
        json.dump(existing, open(self.registry, "w"))
        v = json.loads(self.post("get-version-info")[1])["versions"]
        self.assertEqual((v["serial_number"], v["unique_device_id"]), ("C02ABCDEDNCT", "U-1"))
        self.assertEqual(json.load(open(self.registry)), existing)

    def test_unreadable_registry_fails_instead_of_issuing_a_new_identity(self):
        open(self.registry, "w").write("{not json")
        self.assertEqual(self.post("get-version-info")[0], 502)
        self.assertEqual(open(self.registry).read(), "{not json")

    def test_app_client_and_passthrough_get_the_relay_reply_untouched(self):
        self.assertEqual(json.loads(self.post("get-version-info", app=True)[1]), IPHONE)
        self.start(STAGE="passthrough")
        self.assertEqual(json.loads(self.post("get-version-info")[1]), IPHONE)
        self.assertFalse(os.path.exists(self.registry))

    def test_other_commands_and_headers_pass_through(self):
        self.assertEqual(self.post("get-validation-data", body=b"{}"), (200, b'{"data":"dmFsaWRhdGlvbg=="}'))
        self.assertEqual(FakeRelay.calls[-1]["headers"]["Authorization"], "Bearer CODE-1")
        self.assertEqual(FakeRelay.calls[-1]["body"], b"{}")
        calls = len(FakeRelay.calls)
        for command in ("sign-data", "activate"):
            self.assertEqual(self.post(command)[0], 401)
        self.assertEqual(len(FakeRelay.calls), calls)  # never reach the relay iPhone

    def test_unknown_codes_and_paths_are_refused(self):
        self.assertEqual(self.post("get-version-info", code="SOMEONE-ELSE")[0], 403)
        self.assertEqual(FakeRelay.calls, [])
        req = urllib.request.Request(f"http://127.0.0.1:{self.proxy.server_port}/other", data=b"", method="POST")
        with self.assertRaises(urllib.error.HTTPError) as e:
            urllib.request.urlopen(req)
        self.assertEqual(e.exception.code, 404)
        self.assertEqual(urllib.request.urlopen(f"http://127.0.0.1:{self.proxy.server_port}/health").read(), b"ok")

    def test_codes_are_required(self):
        with self.assertRaises(SystemExit):
            relay_proxy.Config({})


if __name__ == "__main__":
    unittest.main()
