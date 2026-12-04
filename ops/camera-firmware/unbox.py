#!/usr/bin/env python3
"""unbox.py: take a brand-new, unopened Reolink Duo 3 from the box to "ready to flash" over the local network only.
No Reolink app, no Reolink cloud or relay. Runs before replayfw.py (flash) and provision.py. Stdlib + reolink-cli.

Where it runs
  --bench local                 on a Linux box on the bench LAN with reolink-cli installed (the recommended bench)
  --bench jump:<user@host>      on vps1, reaching the bench LAN through a Windows/Linux PC there over SSH
                                (today: meesh@100.79.29.23 = ayeshpc). The camera's ports are forwarded with ssh -L;
                                the LAN scan and the Wi-Fi QR page run on that PC with its own Python (py -3).

Steps (each checks the real state first; a rerun resumes; --dry-run changes nothing):
  find      the camera with the UID on its box label: reolink-cli discover (local bench), else a TCP scan of the bench
            subnet for Baichuan 9000 / HTTP 80; candidates are identified by reading their UID after login
  wifi      Wi-Fi model not on the LAN yet: show the Reolink Wi-Fi QR for the BENCH network (served from memory on
            the bench PC); the camera reads it with its own lens; wait until it appears. --ethernet skips this.
  init      factory state = admin with a blank password. Generate a bench admin password, keep it only in
            /run/replay-unbox/<UID>.json (0600, tmpfs), set it over Baichuan (users passwd --password-stdin), log in.
            A camera that already has an unknown password is refused (factory-reset it with its reset button).
  ports     fresh 4989 units ship with HTTP/RTSP off: enable them over Baichuan (config set network, read-modify-
            write) and prove HTTP with Login/GetDevInfo/Logout
  autoupd   Reolink auto-update off at once (a unit on the bench Wi-Fi could pull 5770 before we flash)
  handoff   print the exact replayfw / provision commands

Every camera action refuses the production cameras by identity (manifest protected_cameras) before any write.
Passwords: the bench Wi-Fi password from env BENCH_WIFI_PASS; camera passwords never on argv.
"""
import argparse
import datetime
import ipaddress
import json
import os
import re
import secrets
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import replayfw as fw  # noqa: E402

CLI = "/root/.local/bin/reolink-cli"
STATE_DIR = "/run/replay-unbox"
ADMIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"
QR_JS = "https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js"


class Stop(Exception):
    pass


# ---------------------------------------------------------------- the Wi-Fi QR (same payload as reolink_wifi_qr.py)

def wifi_qr_payload(ssid, password, uid):
    for label, v in (("ssid", ssid), ("password", password)):
        if any(c in v for c in "<>&"):
            raise Stop("%s contains < > or &: the camera's QR payload has no escaping" % label)
        if any(ord(c) > 126 or ord(c) < 32 for c in v):
            raise Stop("%s must be printable ASCII for the QR page" % label)
    if not 1 <= len(ssid) <= 32 or len(password) > 64:
        raise Stop("SSID must be 1-32 bytes and the password at most 64")
    return "<QR><S>%s</S><P>%s</P><C>%s</C></QR>" % (ssid, password, uid.strip()[-4:])


def qr_page(payload, ssid):
    js_payload = json.dumps(payload)
    return ("<!doctype html><html><head><meta charset='utf-8'><title>Camera Wi-Fi</title>"
            "<style>html,body{margin:0;background:#fff;color:#000;font:18px sans-serif;text-align:center}"
            "#q{display:inline-block;margin:24px;padding:24px;background:#fff}</style></head><body>"
            "<p>Hold the camera 20-30 cm from this screen, brightness up. Network: <b>%s</b></p><div id='q'></div>"
            "<script src='%s'></script><script>new QRCode(document.getElementById('q'),{text:%s,width:560,"
            "height:560,correctLevel:QRCode.CorrectLevel.L});</script></body></html>" % (ssid, QR_JS, js_payload))


# ---------------------------------------------------------------- the bench: where the LAN is

class LocalBench:
    """This machine is on the camera's LAN."""
    kind = "local"

    def __init__(self, would=None, dry=False):
        self.would, self.dry = would if would is not None else [], dry
        self._srv = None

    def scan(self, subnet, ports=(9000, 80), timeout=0.4):
        net = ipaddress.ip_network(subnet, strict=False)
        if net.num_addresses > 1024:
            raise Stop("subnet %s is too big to scan" % subnet)
        found = {}
        lock = threading.Lock()

        def probe(ip):
            for p in ports:
                try:
                    with socket.create_connection((str(ip), p), timeout=timeout):
                        with lock:
                            found.setdefault(str(ip), []).append(p)
                except OSError:
                    pass
        threads = [threading.Thread(target=probe, args=(ip,)) for ip in net.hosts()]
        for i in range(0, len(threads), 64):
            batch = threads[i:i + 64]
            for t in batch:
                t.start()
            for t in batch:
                t.join()
        return found

    def endpoint(self, ip, port):
        return ip, port

    def show_qr(self, html):
        if self.dry:
            self.would.append("bench: serve the Wi-Fi QR page from memory on http://127.0.0.1:8765/ (open it full-screen)")
            return "http://127.0.0.1:8765/"
        body = html.encode()

        class H(BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *a):
                pass
        self._srv = ThreadingHTTPServer(("127.0.0.1", 8765), H)
        threading.Thread(target=self._srv.serve_forever, daemon=True).start()
        return "http://127.0.0.1:8765/"

    def hide_qr(self):
        if self._srv:
            self._srv.shutdown()
            self._srv.server_close()
            self._srv = None

    def close(self):
        self.hide_qr()


SCAN_PY = r"""
import socket, sys, json, threading, ipaddress
net, ports = ipaddress.ip_network(sys.argv[1], strict=False), [int(p) for p in sys.argv[2].split(",")]
found, lock = {}, threading.Lock()
def probe(ip):
    for p in ports:
        try:
            socket.create_connection((str(ip), p), timeout=0.4).close()
            with lock: found.setdefault(str(ip), []).append(p)
        except OSError: pass
ts = [threading.Thread(target=probe, args=(ip,)) for ip in net.hosts()]
for i in range(0, len(ts), 64):
    [t.start() for t in ts[i:i+64]]; [t.join() for t in ts[i:i+64]]
print(json.dumps(found))
"""

QR_SERVE_PY = r"""
import sys, http.server
body = sys.stdin.buffer.read()
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Cache-Control", "no-store"); self.end_headers(); self.wfile.write(body)
    def log_message(self, *a): pass
print("serving", flush=True)
http.server.HTTPServer(("127.0.0.1", 8765), H).serve_forever()
"""


class JumpBench:
    """vps1 reaches the bench LAN through a PC there (ssh). Nothing is installed on that PC."""
    kind = "jump"

    def __init__(self, jump, would=None, dry=False, python="py -3"):
        self.jump, self.python = jump, python
        self.would, self.dry = would if would is not None else [], dry
        self.forwards = {}
        self._qr = None

    def _ssh(self, *extra):
        return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ExitOnForwardFailure=yes"] + list(extra)

    def scan(self, subnet, ports=(9000, 80)):
        p = subprocess.run(self._ssh(self.jump, "%s - %s %s" % (self.python, subnet, ",".join(map(str, ports)))),
                           input=SCAN_PY, capture_output=True, text=True, timeout=180)
        try:
            return json.loads(p.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            raise Stop("LAN scan through %s failed: %s" % (self.jump, (p.stderr or p.stdout).strip()[:200]))

    def endpoint(self, ip, port):
        """A local port on this host forwarded to ip:port on the bench LAN (reads and writes both go through it)."""
        key = (ip, port)
        if key in self.forwards:
            return "127.0.0.1", self.forwards[key][0]
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            lp = s.getsockname()[1]
        proc = subprocess.Popen(self._ssh("-N", "-L", "127.0.0.1:%d:%s:%d" % (lp, ip, port), self.jump),
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(50):
            try:
                with socket.create_connection(("127.0.0.1", lp), timeout=0.5):
                    break
            except OSError:
                time.sleep(0.2)
        self.forwards[key] = (lp, proc)
        return "127.0.0.1", lp

    def show_qr(self, html):
        if self.dry:
            self.would.append("bench %s: serve the Wi-Fi QR page from memory on its http://127.0.0.1:8765/ "
                              "(open it full-screen on that PC)" % self.jump)
            return "http://127.0.0.1:8765/ on %s" % self.jump
        self._qr = subprocess.Popen(self._ssh(self.jump, "%s -c %s" % (self.python, json.dumps(QR_SERVE_PY))),
                                    stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self._qr.stdin.write(html.encode())
        self._qr.stdin.close()
        return "http://127.0.0.1:8765/ on %s" % self.jump

    def hide_qr(self):
        if self._qr:
            self._qr.terminate()
            self._qr = None

    def close(self):
        self.hide_qr()
        for lp, proc in self.forwards.values():
            proc.terminate()
        self.forwards = {}


# ---------------------------------------------------------------- reolink-cli (Baichuan on TCP 9000)

class Cli:
    """reolink-cli against one camera. The password goes in REOLINK_PASSWORD (env) or on stdin, never argv;
    only the factory blank password is passed as --password ''."""

    def __init__(self, cli=CLI, gateway=None, dry=False, would=None):
        self.cli, self.gateway, self.dry = cli, gateway, dry
        self.would = would if would is not None else []

    def _run(self, host, port, password, args, stdin=None, write=False, timeout=90):
        base = [self.cli, "--output", "json", "--host", "%s:%d" % (host, port), "--user", "admin"]
        if self.gateway:
            base[1:1] = ["--gateway-addr", self.gateway]
        env = dict(os.environ)
        env.pop("REOLINK_PASSWORD", None)
        if password == "":
            base += ["--password", ""]
        else:
            env["REOLINK_PASSWORD"] = password
        if write and self.dry:
            self.would.append("reolink-cli --host %s:%d %s%s" % (host, port, " ".join(args),
                                                                 "   <<< (on stdin)" if stdin else ""))
            return {"ok": True, "data": None}
        p = subprocess.run(base + list(args), input=stdin, capture_output=True, text=True, timeout=timeout, env=env,
                           cwd="/tmp" if os.path.isdir("/tmp") else None)
        try:
            return json.loads(p.stdout)
        except ValueError:
            return {"ok": False, "error": (p.stderr or p.stdout).strip()[:300]}

    def login_ok(self, host, port, password):
        return bool(self._run(host, port, password, ["login"]).get("ok"))

    def uid(self, host, port, password):
        r = self._run(host, port, password, ["raw", "114"])
        self.last_error = r.get("error")
        m = re.search(r"<uid>([0-9A-Za-z]+)</uid>", json.dumps(r.get("data")))
        return m.group(1).upper() if m else None

    def info(self, host, port, password):
        r = self._run(host, port, password, ["info"])
        return r.get("data") if r.get("ok") else None

    def set_password(self, host, port, old, new):
        r = self._run(host, port, old, ["users", "passwd", "admin", "--password-stdin"], stdin=new + "\n", write=True)
        if not r.get("ok"):
            raise Stop("users passwd refused: %s" % r.get("error"))

    def network(self, host, port, password):
        r = self._run(host, port, password, ["config", "get", "network"])
        if not r.get("ok"):
            raise Stop("config get network failed: %s" % r.get("error"))
        return r["data"]["value"]

    def set_network(self, host, port, password, value):
        r = self._run(host, port, password, ["config", "set", "network", "--value", json.dumps(value)], write=True)
        if not r.get("ok"):
            raise Stop("config set network refused: %s" % r.get("error"))

    def discover(self, timeout_s=4):
        r = self._run_plain(["discover", "--timeout-secs", str(timeout_s)])
        out = []
        for d in (r.get("data") or []) if isinstance(r.get("data"), list) else (r.get("data") or {}).get("devices", []):
            ip = d.get("ip") or d.get("host") or d.get("address")
            uid = d.get("uid") or d.get("UID")
            if ip:
                out.append({"ip": str(ip).split(":")[0], "uid": (uid or "").upper() or None})
        return out

    def _run_plain(self, args):
        p = subprocess.run([self.cli, "--output", "json"] + args, capture_output=True, text=True, timeout=60)
        try:
            return json.loads(p.stdout)
        except ValueError:
            return {"ok": False}


# ---------------------------------------------------------------- the run

class Unbox:
    def __init__(self, uid, bench, cli, manifest, subnet=None, ip=None, ethernet=False, bench_ssid=None,
                 bench_wifi_pass=None, dry=False, out=print, state_dir=STATE_DIR, wifi_wait_s=300, poll=5,
                 http_factory=None, given_password=None, baichuan_port=9000, http_port=None):
        self.label_uid = uid.strip().upper().replace("-", "").replace(" ", "")
        self.bench, self.cli, self.man = bench, cli, manifest
        self.subnet, self.ip, self.ethernet = subnet, ip, ethernet
        self.bench_ssid, self.bench_wifi_pass = bench_ssid, bench_wifi_pass
        self.dry, self.out, self.state_dir = dry, out, state_dir
        self.wifi_wait_s, self.poll = wifi_wait_s, poll
        self.http_factory = http_factory or (lambda host, port: fw.Target("http://%s:%d" % (host, port), host, 0, "host"))
        self.given_password, self.baichuan_port, self.http_port = given_password, baichuan_port, http_port
        self.step = "find"
        self.refused = []
        self.pw = None
        self.report = []

    def say(self, step, status, msg=""):
        self.step = step
        self.report.append((step, status, msg))
        self.out("== %-8s %-8s %s" % (step, status, msg))

    def flush(self):
        for w in self.bench.would + self.cli.would:
            self.out("   WOULD: " + w)
        del self.bench.would[:]
        del self.cli.would[:]

    # state file: the bench admin password, only on tmpfs, 0600
    def state_path(self):
        return os.path.join(self.state_dir, "%s.json" % self.label_uid)

    def load_state(self):
        try:
            with open(self.state_path(), encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def save_state(self, obj):
        if self.dry:
            self.cli.would.append("write %s (mode 600): bench admin password, uid, ip" % self.state_path())
            return
        os.makedirs(self.state_dir, mode=0o700, exist_ok=True)
        os.chmod(self.state_dir, 0o700)
        tmp = self.state_path() + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f)
        os.replace(tmp, self.state_path())

    def check_identity(self, uid, info=None):
        det = {"uid": uid, "serial": (info or {}).get("serial"), "hardVer": (info or {}).get("hardware_version")}
        try:
            fw.check_identity(self.man, det, "write")
        except fw.Refused as e:
            raise Stop(str(e))

    def bc(self, ip):
        return self.bench.endpoint(ip, self.baichuan_port)

    # -- steps
    def hint(self):
        if not self.refused:
            return ""
        return ("; %s answer(s) on Baichuan but refuse both our bench password and the factory blank one: if that "
                "is this camera, it was set up elsewhere. factory-reset it (hold the reset button ~10 s until the voice "
                "prompt) and rerun" % ", ".join(sorted(set(self.refused))))

    def identify(self, ip):
        """Read the UID of the camera at ip. Tries our stored bench password, then the factory blank one (2 logins)."""
        host, port = self.bc(ip)
        st = self.load_state() or {}
        for label, pw in (("bench", st.get("password")), ("given", self.given_password), ("factory blank", "")):
            if pw is None:
                continue
            uid = self.cli.uid(host, port, pw)
            if uid:
                return uid, pw, label
        if re.search(r"(?i)login|auth|401|password|credential", str(getattr(self.cli, "last_error", "") or "")):
            self.refused.append(ip)
        return None, None, None

    def find(self, quiet=False):
        cands = []
        if self.ip:
            cands = [self.ip]
        else:
            st = self.load_state() or {}
            if st.get("ip"):
                cands.append(st["ip"])
            if self.bench.kind == "local":
                for d in self.cli.discover():
                    if d.get("uid") == self.label_uid:
                        cands.insert(0, d["ip"])
            if self.subnet:
                found = self.bench.scan(self.subnet)
                cands += [ip for ip, ports in sorted(found.items()) if self.baichuan_port in ports and ip not in cands]
        if len(cands) > 6:
            raise Stop("%d hosts answer on 9000; give --ip (logins on strangers' cameras would count against "
                       "their lockout)" % len(cands))
        for ip in cands:
            uid, pw, how = self.identify(ip)
            if uid == self.label_uid:
                self.ipaddr, self.pw, self.login_how = ip, pw, how
                self.say("find", "ok", "UID %s at %s (logged in with the %s password)" % (uid, ip, how))
                return True
        if not quiet:
            self.say("find", "missing", "UID %s not on the bench LAN (checked %s)%s" % (
                self.label_uid, ", ".join(cands) or "nothing", self.hint()))
        return False

    def wifi(self):
        if self.ethernet:
            raise Stop("UID %s is not on the bench LAN and --ethernet was given: check the cable and DHCP%s"
                       % (self.label_uid, self.hint()))
        if not (self.bench_ssid and self.bench_wifi_pass):
            raise Stop("camera not on the LAN: give --bench-ssid and BENCH_WIFI_PASS for the Wi-Fi QR")
        url = self.bench.show_qr(qr_page(wifi_qr_payload(self.bench_ssid, self.bench_wifi_pass, self.label_uid),
                                         self.bench_ssid))
        self.say("wifi", "QR", "open %s full-screen and hold the camera 20-30 cm from it (power it on first)" % url)
        if self.dry:
            self.flush()
            return False
        try:
            t0 = time.time()
            while time.time() - t0 < self.wifi_wait_s:
                if self.find(quiet=True):
                    self.say("wifi", "ok", "the camera joined %s after %.0f s" % (self.bench_ssid, time.time() - t0))
                    return True
                time.sleep(self.poll)
        finally:
            self.bench.hide_qr()
        raise Stop("the camera did not appear on %s within %d s: is it in setup mode (voice prompt), close to the "
                   "screen, and is %s a 2.4 GHz WPA2 network?" % (self.bench_ssid, self.wifi_wait_s, self.bench_ssid))

    def init(self):
        host, port = self.bc(self.ipaddr)
        info = self.cli.info(host, port, self.pw) or {}
        self.check_identity(self.label_uid, info)        # cam1/cam3 by UID or serial: never touched
        self.info = info
        st = self.load_state() or {}
        if self.login_how in ("bench", "given"):
            self.say("init", "done", "the bench password from %s logs in" % self.state_path())
            return
        new = st.get("password") or "".join(secrets.choice(ADMIN_ALPHABET) for _ in range(20))
        self.save_state({"uid": self.label_uid, "ip": self.ipaddr, "password": new,
                         "at": datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")})
        self.cli.set_password(host, port, "", new)
        if self.dry:
            self.say("init", "WOULD", "factory blank password -> a generated bench password (kept in %s)"
                     % self.state_path())
            self.flush()
            return
        if not self.cli.login_ok(host, port, new):
            raise Stop("after users passwd the new bench password does not log in; it is kept in %s, rerun to retry"
                       % self.state_path())
        self.pw = new
        self.say("init", "done", "bench admin password set (only in %s)" % self.state_path())

    def ports(self):
        host, port = self.bc(self.ipaddr)
        net = self.cli.network(host, port, self.pw)
        need = [k for k in ("httpPort", "rtspPort") if not (net.get(k) or {}).get("enable")]
        if need:
            new = json.loads(json.dumps(net))
            for k in need:
                new.setdefault(k, {}).update(enable=1)
            new["httpPort"].setdefault("port", 80)
            new["rtspPort"].setdefault("port", 554)
            self.cli.set_network(host, port, self.pw, new)
            if self.dry:
                self.say("ports", "WOULD", "enable %s over Baichuan" % ", ".join(need))
                self.flush()
                return
            net = self.cli.network(host, port, self.pw)
            if not all((net.get(k) or {}).get("enable") for k in ("httpPort", "rtspPort")):
                raise Stop("config set network did not stick: %s" % json.dumps(net))
        hp = self.http_port or (net.get("httpPort") or {}).get("port", 80)
        h, p = self.bench.endpoint(self.ipaddr, hp)
        t = self.http_factory(h, p)
        cam = fw.Camera(t, self.pw)
        try:
            cam.login()
            try:
                di = cam.dev_info()
            finally:
                cam.logout()
        except Exception as e:  # noqa: BLE001
            raise Stop("HTTP on port %d does not answer a Login/GetDevInfo: %s" % (hp, e))
        self.http = (h, p)
        self.say("ports", "done" if not need else "set", "HTTP %d (%s %s) and RTSP %d on" % (
            hp, di.get("hardVer"), di.get("firmVer"), (net.get("rtspPort") or {}).get("port", 554)))

    def autoupd(self):
        if not hasattr(self, "http"):
            self.say("autoupd", "WOULD", "after HTTP is on: SetAutoUpgrade enable 0, read back")
            return
        t = self.http_factory(*self.http)

        def call(cmd, param=None):
            cam = fw.Camera(t, self.pw)
            cam.login()
            try:
                return cam.call(cmd, param or {})
            finally:
                cam.logout()
        en = call("GetAutoUpgrade").get("AutoUpgrade", {}).get("enable")
        if en == 0:
            self.say("autoupd", "done", "Reolink auto-update is off")
            return
        if self.dry:
            self.cli.would.append("camera HTTP: SetAutoUpgrade {\"AutoUpgrade\":{\"enable\":0}} then read back")
            self.say("autoupd", "WOULD", "auto-update %r -> 0" % en)
            self.flush()
            return
        call("SetAutoUpgrade", {"AutoUpgrade": {"enable": 0}})
        if call("GetAutoUpgrade").get("AutoUpgrade", {}).get("enable") != 0:
            raise Stop("auto-update still on after SetAutoUpgrade")
        self.say("autoupd", "done", "auto-update %r -> 0" % en)

    def handoff(self):
        sp = self.state_path()
        ip = getattr(self, "ipaddr", "<camera-ip>")
        jump = getattr(self.bench, "jump", None)
        self.say("handoff", "next", "")
        if jump:
            self.out("   vps1 (forwards through the bench PC; keep this running):")
            self.out("     ssh -N -L 127.0.0.1:19180:%s:80 -L 127.0.0.1:19122:%s:22 %s" % (ip, ip, jump))
            host, sshp = "http://127.0.0.1:19180", 19122
        else:
            host, sshp = "http://%s" % ip, 22
        self.out("   1. replayfw.py plan  --host %s --ssh-port %d --password-file %s" % (host, sshp, sp))
        self.out("   2. replayfw.py flash --host %s --ssh-port %d --password-file %s --pak <manifest build pak> "
                 "--confirm-board <hardVer>   (HTTP chunked upload with the 250 s abort; NEEDS MOHAMMED'S OK)"
                 % (host, sshp, sp))
        self.out("   3. replayfw.py verify --host %s --ssh-port %d --password-file %s --ssh-key <fleet key>" % (
            host, sshp, sp))
        self.out("   4. vps1: ssh -N -R ... is not needed in jump mode: provision.py --ssh-port 19122 --http-port 19180 "
                 "--bench-pass-file %s --fleet-key <fleet key> --dry-run, then without --dry-run "
                 "(REPLAY_CLAIM_TOKEN=<the app's kit token>)" % sp)
        self.out("   Not used: reolink-cli system upgrade (Baichuan). It streams the whole pak with no per-chunk abort, its")
        self.out("   NAME handling (the version gate) is unknown, and it is unproven on 4989/NT17. The HTTP path is proven")
        self.out("   on cam3 (480 KB chunks, aborts before the final chunk when the 250 s watchdog budget is at risk).")

    def run(self):
        try:
            if not self.find():
                if not self.wifi():
                    if self.dry:
                        self.say("init", "WOULD", "after the camera joins: blank password -> bench password")
                        self.say("ports", "WOULD", "enable HTTP and RTSP over Baichuan if off")
                        self.handoff()
                        return True
            for name in ("init", "ports", "autoupd", "handoff"):
                self.step = name
                getattr(self, name)()
            return True
        except Stop as e:
            self.say(self.step, "STOP", str(e))
            return False
        finally:
            self.bench.close()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--uid", required=True, help="UID from the box label / QR (16 characters)")
    ap.add_argument("--bench", default="local", help="local, or jump:<user@host> (e.g. jump:meesh@100.79.29.23)")
    ap.add_argument("--subnet", help="bench LAN to scan, e.g. 192.168.0.0/24")
    ap.add_argument("--ip", help="the camera's IP when already known")
    ap.add_argument("--ethernet", action="store_true", help="wired camera: no Wi-Fi QR step")
    ap.add_argument("--bench-ssid", help="the bench Wi-Fi the camera should join (password in env BENCH_WIFI_PASS)")
    ap.add_argument("--cli", default=CLI)
    ap.add_argument("--gateway", help="reolink-gateway address, e.g. 127.0.0.1:9100 (default: direct)")
    ap.add_argument("--manifest", default=fw.DEFAULT_MANIFEST)
    ap.add_argument("--state-dir", default=STATE_DIR)
    ap.add_argument("--wifi-wait", type=int, default=300)
    ap.add_argument("--password-env", help="env var holding a password to try before the factory blank one "
                    "(a camera that is already ours); the value is never printed")
    ap.add_argument("--baichuan-port", type=int, default=9000)
    ap.add_argument("--http-port", type=int)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args(argv)
    if not re.fullmatch(r"[0-9A-Z]{16}", a.uid.strip().upper().replace("-", "").replace(" ", "")):
        ap.error("--uid must be the 16-character Reolink UID")
    would = []
    if a.bench == "local":
        bench = LocalBench(would=would, dry=a.dry_run)
    elif a.bench.startswith("jump:"):
        bench = JumpBench(a.bench[5:], would=would, dry=a.dry_run)
    else:
        ap.error("--bench is local or jump:<user@host>")
    cli = Cli(a.cli, gateway=a.gateway, dry=a.dry_run, would=[])
    print("unbox %s (%s) %s" % (a.uid, "DRY RUN: nothing is written" if a.dry_run else "APPLY",
                                time.strftime("%Y-%m-%d %H:%M:%SZ", time.gmtime())))
    ok = Unbox(a.uid, bench, cli, fw.load_manifest(a.manifest), subnet=a.subnet, ip=a.ip, ethernet=a.ethernet,
               bench_ssid=a.bench_ssid, bench_wifi_pass=os.environ.get("BENCH_WIFI_PASS"), dry=a.dry_run,
               state_dir=a.state_dir, wifi_wait_s=a.wifi_wait,
               given_password=os.environ.get(a.password_env) if a.password_env else None,
               baichuan_port=a.baichuan_port, http_port=a.http_port).run()
    return 0 if ok else 3


if __name__ == "__main__":
    sys.exit(main())
