#!/usr/bin/env python3
"""Relay proxy: the engine's RELAY_HOST, in front of a registration relay.

The engine asks a registration relay (beeper/registration-relay, with the relay
iPhone's Validation Relay app on the other end) for two things:

  get-version-info     the device identity the registration uses
  get-validation-data  fresh validation data for each IDS (re-)registration

Since Oct 2026 Apple's activation refuses iPhone-class identities from software
but accepts Mac-class ones with a well-formed iMac serial. So for the engine's
get-version-info this proxy swaps the relay iPhone's serial_number and
unique_device_id for a synthetic iMac13,1-style pair, kept per relay device in
a registry file. Everything else passes through unchanged.

Validation Relay ignores every other command (activate, sign-data), and the
relay drops the phone when it doesn't answer one within 60 s. So any command
outside ALLOWED_COMMANDS gets an immediate 401, as from Beeper's hosted relay,
and never reaches the phone.

Apple activates each serial once: an identity in the registry must never change,
be reused or be deleted. The registry is a JSON object keyed by the relay
device's real unique_device_id:

  { "<udid>": { "hybrid_serial", "hybrid_udid", "real_serial",
                "hardware_version", "created", ... } }

Unknown keys and fields are kept as they are.

Only the engine's own client is rewritten. It sends neither User-Agent nor
Content-Type (the OpenBubbles app's other, Dart, client sends both and only
uses the reply to pick a setup screen).

Env:
  UPSTREAM       relay URL (default http://registration-relay:8000)
  ALLOWED_CODES  comma-separated relay codes to serve; any other gets 403.
                 Required unless ALLOW_ANY_CODE=1.
  REGISTRY_PATH  default /data/registry.json
  ALLOWED_COMMANDS  default get-version-info,get-validation-data
  STAGE          rewrite (default) | passthrough
  BIND / PORT    default 0.0.0.0:8080

Python standard library only.
"""
import hmac
import json
import os
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PREFIX = "/api/v1/bridge/"
FORWARD = ("Authorization", "X-Beeper-Access-Token", "Content-Type", "Accept-Language")
# Model codes (the serial's last four) that iMac13,1 serials use.
IMAC13_1_MODELS = ("DNCT", "DNCR", "DNML", "DNMM", "F8QM", "F8QN", "F9RN",
                   "FC6M", "FC6N", "FC6P", "FD55", "FD5Y", "FF7L")
SERIAL_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ0123456789"  # Apple serials skip I and O
YEAR_CHARS = "CDFGHJKLMNPQRSTUVWX"
WEEK_CHARS = "123456789CDFGHJKLMNPQRSTVW"


def log(msg):
    sys.stdout.write(f"[relay-proxy] {msg}\n")
    sys.stdout.flush()


def shape(versions):
    """Field lengths only: identities and validation data never reach the log."""
    return json.dumps({k: "<null>" if v is None else f"<len {len(str(v))}>" for k, v in versions.items()},
                      sort_keys=True)


def new_identity():
    """An iMac13,1-style serial: C02, a year and a week character, three unique
    characters, a model code. Exactly 12 characters: Apple rejects 13."""
    serial = ("C02" + secrets.choice(YEAR_CHARS) + secrets.choice(WEEK_CHARS)
              + "".join(secrets.choice(SERIAL_CHARS) for _ in range(3)) + secrets.choice(IMAC13_1_MODELS))
    assert len(serial) == 12
    return {"hybrid_serial": serial, "hybrid_udid": str(uuid.uuid4()).upper()}


class Registry:
    def __init__(self, path):
        self.path = path
        self.lock = threading.Lock()

    def _load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                data = json.load(f)
        except FileNotFoundError:
            return {}
        if not isinstance(data, dict):
            raise ValueError("registry is not a JSON object")
        return data

    def identity(self, real_udid, real_serial, hardware_version):
        """The relay device's identity, made and saved the first time it's seen.
        An unreadable registry is an error, never an empty one: starting over
        would issue a second identity for a device that already has one."""
        with self.lock:
            reg = self._load()
            entry = reg.get(real_udid)
            if entry is not None:
                return entry
            entry = {**new_identity(), "real_serial": real_serial, "hardware_version": hardware_version,
                     "created": time.strftime("%Y-%m-%d %H:%M:%S")}
            reg[real_udid] = entry
            os.makedirs(os.path.dirname(self.path) or ".", exist_ok=True)
            tmp = self.path + ".tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                json.dump(reg, f, indent=1, sort_keys=True)
                f.flush()
                os.fsync(f.fileno())
            os.replace(tmp, self.path)
            log(f"new relay device {real_udid[:4]}…: issued an identity")
            return entry


class Config:
    def __init__(self, env=os.environ):
        self.upstream = env.get("UPSTREAM", "http://registration-relay:8000").rstrip("/")
        self.codes = [c.strip() for c in env.get("ALLOWED_CODES", "").split(",") if c.strip()]
        self.allow_any = env.get("ALLOW_ANY_CODE") == "1"
        if not self.codes and not self.allow_any:
            raise SystemExit("ALLOWED_CODES must list the relay codes to serve (or set ALLOW_ANY_CODE=1)")
        self.commands = {c.strip() for c in env.get("ALLOWED_COMMANDS", "get-version-info,get-validation-data").split(",")
                         if c.strip()}
        self.stage = env.get("STAGE", "rewrite")
        if self.stage not in ("rewrite", "passthrough"):
            raise SystemExit("STAGE must be rewrite or passthrough")
        self.registry = Registry(env.get("REGISTRY_PATH", "/data/registry.json"))
        self.bind = env.get("BIND", "0.0.0.0")
        self.port = int(env.get("PORT", "8080"))

    def code_allowed(self, authorization):
        if self.allow_any:
            return True
        code = authorization[7:].strip() if authorization.startswith("Bearer ") else ""
        return any(hmac.compare_digest(code.encode(), c.encode()) for c in self.codes)


def make_handler(cfg):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def reply(self, status, body=b"", ctype="text/plain"):
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/health":
                return self.reply(200, b"ok")
            self.reply(404, b"not found")

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            if not self.path.startswith(PREFIX):
                log(f"unexpected path -> 404")
                return self.reply(404, b"not found")
            if not cfg.code_allowed(self.headers.get("Authorization", "")):
                log("relay code not allowed -> 403")
                return self.reply(403, b"not permitted")
            command = self.path[len(PREFIX):].split("?")[0].strip("/")
            if command not in cfg.commands:
                log(f"{command}: 401, not sent to the relay iPhone")
                return self.reply(401)
            engine = self.headers.get("User-Agent") is None and self.headers.get("Content-Type") is None

            req = urllib.request.Request(cfg.upstream + self.path, data=body, method="POST")
            for h in FORWARD:
                if self.headers.get(h):
                    req.add_header(h, self.headers[h])
            try:
                # The relay waits up to 60 s for the phone.
                with urllib.request.urlopen(req, timeout=70) as resp:
                    status, rbody, ctype = resp.status, resp.read(), resp.headers.get("Content-Type", "application/json")
            except urllib.error.HTTPError as e:
                status, rbody, ctype = e.code, e.read(), e.headers.get("Content-Type", "application/json")
            except Exception as e:
                log(f"{command}: upstream error {type(e).__name__}")
                return self.reply(502, b"upstream error")
            log(f"{'engine' if engine else 'app'} {command}: upstream {status}, {len(rbody)} bytes")

            if command == "get-version-info" and status == 200 and engine and cfg.stage == "rewrite":
                try:
                    data = json.loads(rbody)
                    versions = data["versions"]
                    real_udid = str(versions.get("unique_device_id") or "")
                    if not real_udid:
                        raise ValueError("no unique_device_id")
                    entry = cfg.registry.identity(real_udid, str(versions.get("serial_number", "")),
                                                  str(versions.get("hardware_version", "")))
                    versions["serial_number"] = entry["hybrid_serial"]
                    versions["unique_device_id"] = entry["hybrid_udid"]
                    log(f"served versions {shape(versions)}")
                    rbody = json.dumps(data).encode()
                except Exception as e:
                    # Never hand the engine the iPhone identity Apple refuses: fail, and it retries.
                    log(f"get-version-info rewrite failed ({type(e).__name__}: {e}) -> 502")
                    return self.reply(502, b"rewrite failed")
            self.reply(status, rbody, ctype)

        def log_message(self, *args):
            pass

    return Handler


def main():
    cfg = Config()
    srv = ThreadingHTTPServer((cfg.bind, cfg.port), make_handler(cfg))
    log(f"listening on {cfg.bind}:{cfg.port}, stage {cfg.stage}, {len(cfg.codes)} relay code(s)"
        f"{' (any code)' if cfg.allow_any else ''}")
    srv.serve_forever()


if __name__ == "__main__":
    main()
