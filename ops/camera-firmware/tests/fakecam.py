"""A fake Reolink Duo 3 for the replayfw tests: HTTP API (Login/Logout/GetDevInfo/UpgradePrepare/Upgrade),
an SSH banner port, a 32-slot session pool, the filename version gate, chunk drops, slow uploads and reboots."""
import hashlib
import json
import os
import re
import socket
import struct
import threading
import time
import urllib.parse
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LAYOUTS = {"NT17": (13, 960, 1948), "NT15": (15, 1104, 2244)}


def make_pak(path, family, size, seed=0):
    """Synthetic pak with the right magic and the family's CRC formula."""
    entries, table_end, tail = LAYOUTS[family]
    rnd = hashlib.sha256(b"seed%d%s" % (seed, family.encode())).digest()
    body = bytearray((rnd * (size // len(rnd) + 1))[:size])
    for i in range(0, size, 997):
        body[i] = (body[i] + i) & 0xff
    body[0:4] = struct.pack("<I", 0x32725913)
    crc = zlib.crc32(bytes(body[tail:]), 0xffffffff)
    crc = zlib.crc32(b"\x02" + b"\x00" * 7, crc)
    crc = zlib.crc32(bytes(body[24:table_end]), crc) ^ 0xffffffff
    body[8:12] = struct.pack("<I", crc)
    with open(path, "wb") as f:
        f.write(body)
    return hashlib.sha256(body).hexdigest()


def build_of(firmver):
    m = re.match(r"^v\d+\.\d+\.\d+\.(\d+)_", firmver)
    return int(m.group(1))


class FakeCam:
    def __init__(self, hardver, firmver, replay=False, files=None, identities=None, password="pw",
                 chunk_delay=0.0, refuse_names=False, drop_once=(), drop_always_from=None,
                 reboot_after_s=0.2, reboot_down_s=0.6, comes_back="new", never_reboot=False,
                 devinfo_fail=False, detail=None, uid="9527000TESTUID01", serial="111122223333444",
                 final_error=None, wifi_drop_s=0.0, setwifi_refuse=False, modify_refuse=False, http_enabled=True):
        self.hardver, self.firmver, self.replay = hardver, firmver, replay
        self.files = dict(files or {})
        self.identities = identities or {}
        self.password = password
        self.chunk_delay = chunk_delay
        self.refuse_names = refuse_names
        self.drop_once = set(drop_once)
        self.drop_always_from = drop_always_from
        self.reboot_after_s, self.reboot_down_s = reboot_after_s, reboot_down_s
        self.comes_back, self.never_reboot = comes_back, never_reboot
        self.devinfo_fail = devinfo_fail
        self.uid = uid
        self.autoupgrade = 1
        self.wifi = {"freq": 1, "freqPolicy": 1, "password": "benchpass", "protocol": 3, "ssid": "Bench"}
        self.http_writes = []
        self.serial = serial
        # a factory unit: blank admin password, HTTP/RTSP off (Baichuan 9000 only), not on the LAN until it reads
        # the Wi-Fi QR. The Baichuan side is modelled by tests/test_unbox.py's FakeCli on these fields.
        self.http_enabled = http_enabled
        self.network = {"httpPort": {"enable": int(http_enabled), "port": 80}, "httpsPort": {"enable": 0, "port": 443},
                        "onvifPort": {"enable": 0, "port": 8000}, "rtmpPort": {"enable": 0, "port": 1935},
                        "rtspPort": {"enable": int(http_enabled), "port": 554}, "serverPort": {"enable": 0, "port": 9000}}
        self.on_lan = True
        self.qr_seen = None
        self.final_error = final_error      # None | "reject" (error reply, keeps old) | "took" (error reply, flashes)
        self.wifi_drop_s, self.setwifi_refuse, self.modify_refuse = wifi_drop_s, setwifi_refuse, modify_refuse
        self.detail = detail or hardver + "S38E1WF11000000"
        self.sessions = {}
        self.logins = 0
        self.prepare_calls = 0
        self.prepare_pending = None
        self.last_name = None
        self.chunks = {}
        self.chunk_attempts = 0
        self.flashed_sha = None
        self.down_from = self.down_until = None
        self.lock = threading.Lock()
        self._start()

    # -- state helpers
    def is_down(self):
        now = time.time()
        return self.down_from is not None and self.down_from <= now < self.down_until

    def files_md5(self):
        return None if self.is_down() or not self.replay else dict(self.files)

    def _reboot(self):
        now = time.time()
        self.down_from = now + self.reboot_after_s
        self.down_until = self.down_from + self.reboot_down_s
        self.sessions.clear()
        self.prepare_pending = None

    # -- servers
    def _start(self):
        cam = self

        class H(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _drop(self):
                self.close_connection = True
                try:
                    self.connection.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass

            def _send(self, obj):
                data = json.dumps(obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                if cam.is_down() or not cam.http_enabled:
                    return self._drop()
                q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
                if q.get("cmd") != "Snap" or q.get("token") not in cam.sessions:
                    return self._send(cam.err("Snap", -6, "please login first"))
                data = b"\xff\xd8\xff\xe0fake-jpeg" + bytes(64)
                self.send_response(200)
                self.send_header("Content-Type", "image/jpeg")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_POST(self):
                n = int(self.headers.get("Content-Length", 0))
                body = self.rfile.read(n)
                if cam.is_down() or not cam.http_enabled:
                    return self._drop()
                q = dict(urllib.parse.parse_qsl(urllib.parse.urlsplit(self.path).query))
                cmd = q.get("cmd")
                with cam.lock:
                    r = cam.handle(cmd, q, body, self.headers.get("Content-Type", ""))
                if r == "DROP":
                    return self._drop()
                self._send(r)

        self.http = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.http.daemon_threads = True
        self.port = self.http.server_address[1]
        self.url = "http://127.0.0.1:%d" % self.port
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

        self.ssh = socket.socket()
        self.ssh.bind(("127.0.0.1", 0))
        self.ssh.listen(16)
        self.ssh_port = self.ssh.getsockname()[1]
        self._stop = False

        def ssh_loop():
            while not self._stop:
                try:
                    c, _ = self.ssh.accept()
                except OSError:
                    return
                try:
                    if cam.replay and not cam.is_down():
                        c.sendall(b"SSH-2.0-dropbear_2026.94\r\n")
                finally:
                    c.close()

        threading.Thread(target=ssh_loop, daemon=True).start()

    def close(self):
        self._stop = True
        self.http.shutdown()
        self.http.server_close()
        self.ssh.close()

    # -- API
    @staticmethod
    def err(cmd, rsp, detail):
        return [{"cmd": cmd, "code": 1, "error": {"rspCode": rsp, "detail": detail}}]

    @staticmethod
    def ok(cmd, value=None):
        return [{"cmd": cmd, "code": 0, "value": value if value is not None else {"rspCode": 200}}]

    def handle(self, cmd, q, body, ctype):
        if cmd == "Login":
            req = json.loads(body)
            if req[0]["param"]["User"]["password"] != self.password:
                return self.err(cmd, -7, "login failed")
            if len(self.sessions) >= 32:
                return self.err(cmd, -5, "max session")
            self.logins += 1
            tok = "tok%06d" % self.logins
            self.sessions[tok] = time.time()
            return self.ok(cmd, {"Token": {"name": tok, "leaseTime": 3600}})
        if q.get("token") not in self.sessions:
            return self.err(cmd, -6, "please login first")
        if cmd == "Logout":
            self.sessions.pop(q["token"], None)
            return self.ok(cmd)
        if cmd == "GetDevInfo":
            if self.devinfo_fail:
                return self.err(cmd, -4, "param error")
            return self.ok(cmd, {"DevInfo": {"hardVer": self.hardver, "firmVer": self.firmver, "detail": self.detail,
                                             "model": "Reolink Duo 3 WiFi", "itemNo": "W750", "name": "Fake", "serial": self.serial}})
        if cmd == "GetP2p":
            return self.ok(cmd, {"P2p": {"enable": 1, "uid": self.uid}})
        if cmd == "GetAutoUpgrade":
            return self.ok(cmd, {"AutoUpgrade": {"enable": self.autoupgrade}})
        if cmd == "SetAutoUpgrade":
            self.http_writes.append(cmd)
            self.autoupgrade = json.loads(body)[0]["param"]["AutoUpgrade"]["enable"]
            return self.ok(cmd)
        if cmd == "GetWifi":
            return self.ok(cmd, {"Wifi": dict(self.wifi)})
        if cmd == "SetWifi":
            if self.setwifi_refuse:
                return self.err(cmd, -4, "param error")
            self.http_writes.append(cmd)
            self.wifi = dict(json.loads(body)[0]["param"]["Wifi"])
            if self.wifi_drop_s:
                self.down_from = time.time() + 0.15
                self.down_until = self.down_from + self.wifi_drop_s
            return self.ok(cmd)
        if cmd == "ModifyUser":
            if self.modify_refuse:
                return self.err(cmd, -4, "param error")
            self.http_writes.append(cmd)
            self.password = json.loads(body)[0]["param"]["User"]["password"]
            return self.ok(cmd)
        if cmd == "UpgradePrepare":
            self.prepare_calls += 1
            name = json.loads(body)[0]["param"]["fileName"]
            if self.prepare_pending:
                return self.err(cmd, -31, "upgrade busy")
            m = re.match(r"^" + re.escape(self.hardver) + r"\.(\d+)_", name)
            floor = max(build_of(self.firmver), self.last_name or 0)
            if self.refuse_names or not m or int(m.group(1)) <= floor:
                return self.err(cmd, -3, "bad file name")
            self.prepare_pending = name
            self.chunks = {}
            return self.ok(cmd)
        if cmd == "Upgrade":
            self.chunk_attempts += 1
            if not self.prepare_pending:
                return self.err(cmd, -1, "not prepared")
            m = re.search(rb'filename=([^\r\n]+)', body)
            name, _uid, c, total = m.group(1).decode().split("&")
            c, total = int(c), int(total)
            if self.chunk_delay:
                time.sleep(self.chunk_delay)
            if c in self.drop_once:
                self.drop_once.discard(c)
                return "DROP"
            if self.drop_always_from is not None and c >= self.drop_always_from:
                return "DROP"
            head_end = body.index(b"\r\n\r\n") + 4
            tail = ("\r\n--%s--\r\n" % ctype.split("boundary=")[1]).encode()
            self.chunks[c] = body[head_end:len(body) - len(tail)]
            got = sum(len(v) for v in self.chunks.values())
            if got == total:
                blob = b"".join(self.chunks[i] for i in sorted(self.chunks))
                sha = hashlib.sha256(blob).hexdigest()
                self.flashed_sha = sha
                ident = self.identities.get(sha)
                if self.final_error == "reject":
                    return self.err(cmd, -1, "upgrade failed")
                if self.never_reboot:
                    self.prepare_pending = None
                    return self.ok(cmd)
                if self.comes_back == "new" and ident:
                    self.firmver = ident["firmver"]
                    self.replay = True
                    self.files = dict(ident["files"])
                    self.last_name = int(re.match(r"^.*?\.(\d+)_", name).group(1))
                self._reboot()
                if self.final_error == "took":
                    return self.err(cmd, -1, "upgrade failed")
                return "DROP"  # device reboots to flash; the final response is usually lost
            return self.ok(cmd)
        return self.err(cmd, -9, "not supported")
