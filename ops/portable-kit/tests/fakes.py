"""Fakes for the pc2-vps1 tests: a camera's HTTP API, the MediaMTX relay, reolink-cli and the camera shell.
Nothing here talks to a real camera. The fake executables are written into the test's temp dir."""
import json
import os
import socket
import stat
import sys
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

FAKE_CLI = r'''#!%(py)s
"""Fake reolink-cli. Config: $FAKE_CLI_CFG (json). Logs argv (never stdin) to $FAKE_CLI_LOG."""
import json, os, shutil, sys
cfg = json.load(open(os.environ["FAKE_CLI_CFG"]))
a = sys.argv[1:]
open(os.environ["FAKE_CLI_LOG"], "a").write(json.dumps({"argv": a, "pw": bool(os.environ.get("REOLINK_PASSWORD"))}) + "\n")
def opt(name):
    return a[a.index(name) + 1] if name in a else None
def ok(data):
    print(json.dumps({"ok": True, "data": data})); sys.exit(0)
def err(msg, rc=5):
    print(json.dumps({"ok": False, "error": {"code": "NETWORK_ERROR", "message": msg}})); sys.exit(rc)
if "device" in a:
    verb = a[a.index("device") + 1]; alias = a[a.index("device") + 2]
    pw = sys.stdin.readline().strip()
    if not pw: err("no password on stdin")
    p = cfg["aliases"]
    txt = open(p).read() if os.path.exists(p) else ""
    if verb == "add":
        txt += '\n[cameras.%%s]\nhost = "%%s"\nuser = "admin"\n' %% (alias, opt("--host"))
    else:
        out, inside = [], False
        for line in txt.splitlines():
            s = line.strip()
            if s.startswith("["): inside = s == "[cameras.%%s]" %% alias
            elif inside and s.startswith("host"): line = 'host = "%%s"' %% opt("--host")
            out.append(line)
        txt = "\n".join(out) + "\n"
    open(p, "w").write(txt); ok({"alias": alias})
if "raw" in a:
    ok({"response": {"payload": {"xml": "<body><Uid><uid>%%s</uid></Uid></body>" %% cfg.get("uid", "")}}})
if "snapshot" in a:
    shutil.copy(cfg["jpeg"], opt("-o")); ok({})
if "vod" in a and "search" in a:
    ok({"items": cfg.get("items", []), "scanned": len(cfg.get("items", []))})
if "vod" in a and "download" in a:
    name = a[a.index("download") + 1]
    if cfg.get("download") == "refuse":
        err("device error: device rejected command 13 (400)")
    src = os.path.join(cfg["files"], name + ".mp4")
    if not os.path.exists(src): err("no such recording")
    shutil.copy(src, opt("-o")); ok({})
err("fake cli: unsupported " + " ".join(a))
'''

FAKE_SSH = r'''#!%(py)s
"""Fake ssh to the camera shell: serves $FAKE_SSH_FILES/<ymd><hms>.<M|S>.mp4 for a recfile script."""
import os, re, sys
open(os.environ["FAKE_SSH_LOG"], "a").write(" ".join(sys.argv[1:-1]) + "\n")
m = re.search(r"Rec([MS])0\?_(\d{8})_(\d{6})_", sys.argv[-1])
if not m: sys.exit(2)
p = os.path.join(os.environ["FAKE_SSH_FILES"], "%%s%%s.%%s.mp4" %% (m.group(2), m.group(3), m.group(1)))
if not os.path.exists(p): sys.exit(1)
sys.stderr.write("REPLAYDIAG banner on stderr\n")
with open(p, "rb") as f:
    sys.stdout.buffer.write(f.read())
'''


def write_exe(path, text):
    open(path, "w").write(text % {"py": sys.executable})
    os.chmod(path, os.stat(path).st_mode | stat.S_IEXEC)
    return path


def free_base():
    """A LINK_BASE such that cam10's ports (base + 1000 + 9 / 80) are free on loopback."""
    for base in range(41000, 60000, 1000):
        ok = True
        for off in (9, 22, 54, 80, 90):
            s = socket.socket()
            try:
                s.bind(("127.0.0.1", base + 1000 + off))
            except OSError:
                ok = False
            finally:
                s.close()
        if ok:
            return base
    raise RuntimeError("no free ports")


class FakeCamera:
    """The camera's HTTP API (Login/Logout counted, Get* reads, Snap)."""

    def __init__(self, port, password, jpeg_big, jpeg_small, uid):
        self.logins = self.logouts = 0
        self.snaps = []
        cam = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, body, kind="application/json"):
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                if q.get("cmd") == ["Snap"]:
                    cam.snaps.append(q.get("width", ["main"])[0])
                    self._send(open(jpeg_small if "width" in q else jpeg_big, "rb").read(), "image/jpeg")
                else:
                    self.send_error(404)

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))[0]
                cmd = body["cmd"]
                if cmd == "Login":
                    good = body["param"]["User"]["password"] == password
                    cam.logins += good
                    out = {"code": 0, "value": {"Token": {"name": "tok123"}}} if good else {"code": 1, "error": {"rspCode": -7}}
                elif cmd == "Logout":
                    cam.logouts += 1
                    out = {"code": 0}
                else:
                    vals = {"GetDevInfo": {"DevInfo": {"firmVer": "v3.2.0.4989_2509111449"}},
                            "GetHddInfo": {"HddInfo": [{"capacity": 60386, "size": 1509, "mount": 1}]},
                            "GetWifi": {"Wifi": {"ssid": "Replay-ABCD"}}, "GetWifiSignal": {"wifiSignal": 3},
                            "GetLocalLink": {"LocalLink": {"activeLink": "Wifi"}},
                            "GetP2p": {"P2p": {"uid": uid}}}
                    out = {"code": 0, "value": vals.get(cmd, {})}
                self._send(json.dumps([dict(out, cmd=cmd)]).encode())

        self.srv = ThreadingHTTPServer(("127.0.0.1", port), H)
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class FakeRelay:
    """MediaMTX: index.m3u8 -> cookie-check redirect -> master playlist with session URIs; media playlists; segments."""

    def __init__(self):
        self.requests = []
        relay = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                relay.requests.append(self.path)
                u = urllib.parse.urlparse(self.path)
                q = urllib.parse.parse_qs(u.query)
                parts = u.path.strip("/").split("/")
                if len(parts) != 2 or parts[0] not in ("link10", "link10sub"):
                    return self.send_error(404)
                name = parts[1]
                if name == "index.m3u8" and "cookieCheck" not in q:
                    self.send_response(302)
                    self.send_header("Location", u.path + "?cookieCheck=1")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                if name == "index.m3u8":
                    body = ('#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio2_stream.m3u8?session=abc-123-def"\n'
                            '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1536x432\nvideo1_stream.m3u8?session=abc-123-def\n')
                    kind = "application/vnd.apple.mpegurl"
                elif name.endswith("_stream.m3u8"):
                    if q.get("session") != ["abc-123-def"]:
                        return self.send_error(400)
                    body = ('#EXTM3U\n#EXT-X-MAP:URI="x_video1_init.mp4?session=abc-123-def"\n#EXTINF:4.0,\n'
                            'x_video1_seg7.mp4?session=abc-123-def\n')
                    kind = "application/vnd.apple.mpegurl"
                elif name.endswith(".mp4"):
                    body, kind = "SEGMENT-" + parts[0], "video/mp4"
                else:
                    return self.send_error(404)
                b = body.encode()
                self.send_response(200)
                self.send_header("Content-Type", kind)
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

        self.srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = "http://127.0.0.1:%d" % self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def close(self):
        self.srv.shutdown()
        self.srv.server_close()


class Listener:
    """A bare TCP port that accepts (the link's Baichuan forward, as far as a port check can tell)."""

    def __init__(self, port):
        self.s = socket.socket()
        self.s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.s.bind(("127.0.0.1", port))
        self.s.listen(16)

        def loop():
            while True:
                try:
                    c, _ = self.s.accept()
                    c.close()
                except OSError:
                    return
        threading.Thread(target=loop, daemon=True).start()

    def close(self):
        self.s.close()
