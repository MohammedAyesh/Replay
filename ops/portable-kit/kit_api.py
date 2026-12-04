"""Portable camera kits: status, a snapshot, WiFi, live view and the pitch, for the app's camera flow.

Mounted into control.py (x-api-key like every other route):

    from kit_api import router as kit_router
    app.include_router(kit_router)

    GET  /kit/{cam}/status    -> {online, reason, via, link, recording, sd:{totalGB,freeGB}, firmware, ssid, signal, network}
    GET  /kit/{cam}/snapshot?q=main|sub  -> image/jpeg (cmd=Snap, channel 0, the stitched panorama; main = full size)
    POST /kit/{cam}/wifi      {ssid, password} -> SetWifi, read-modify-write
    POST /kit/{cam}/register  {uid, user?, password} -> a camera added in the app, reached by Reolink UID
    POST /kit/{cam}/provision {uid, link} -> admin: a camera running Replay's firmware, on Replay link N (2026-12-04)
    POST|GET|DELETE /kit/{cam}/preview?stream=sub|main   live view: start / state / stop
    GET  /kit/{cam}/preview/{file}?stream=&session=      the live view's HLS files
    POST /kit/{cam}/pitch-fit {points, imageWidth, imageHeight, lengthM, widthM, mastHeightM, source, mode?}
    GET  /kit/{cam}/frame?video=<bunny guid>&t=<seconds>  -> image/jpeg, a frame of a recording

Two kinds of kit camera (/etc/replay/kits.json):

    {"cam10": {"uid": "...", "via": "link", "link": 10}}          Replay's firmware: the camera dials vps1 itself
    {"cam11": {"uid": "...", "via": "cloud", "passFile": "..."}}  a stock camera, reached only through Reolink's relay

A Replay-link camera (camera id camN, link N) opens reverse forwards on vps1's loopback, base = 20000 + 100*N:
+9 Baichuan (reolink-cli), +22 the camera's root shell, +54 RTSP, +80 HTTP API, +90 agent. Everything here reaches it
on 127.0.0.1:<base+80>, its live view comes from the MediaMTX relay (replay-live-relay.service, 127.0.0.1:8898,
paths link<N> = main H.265 and link<N>sub = sub H.264, pulled from the camera only while someone watches), and
record-hq pulls its SD card over the link (control.py, sdpull_cli_job.py, linkpull.py). A cloud camera gets the live
sub stream through Reolink's relay (kit_preview.py) and nothing else.

cam1..cam3 keep their DHCP reservations on 192.168.66.x. Rules from CLAUDE.md: the password never goes to argv or a
log, every login is logged out in a finally (32 session slots, hour-long leases), and nothing here retries a login.
"""
import glob
import json
import os
import re
import secrets
import socket
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from fastapi import APIRouter, Body, Header, HTTPException, Query, Response

router = APIRouter()

DEFAULT_HOSTS = {"cam1": "192.168.66.101", "cam2": "192.168.66.102", "cam3": "192.168.66.103"}
# cam3 has its own password (and firmware 4989 may refuse the plain login anyway).
DEFAULT_PASS_ENV = {"cam3": "/etc/replay/cam3.env:CAM3_PASS"}
KITS_FILE = "/etc/replay/kits.json"
TIMEOUT = 8

HERE = os.path.dirname(os.path.abspath(__file__))
PY = "/opt/replay/venv/bin/python3"
SYSTEMCTL = "systemctl"
CLI = "/root/.local/bin/reolink-cli"
GATEWAY = "127.0.0.1:9100"
CLI_ALIASES = "/root/.config/reolink-cli/aliases.toml"
CAMTUN_KEYS = "/var/lib/camtun/.ssh/authorized_keys"
LINK_BASE = 20000
RELAY = "http://127.0.0.1:8898"
RELAY_CFG = "/run/replay-live/replay-live.yml"
PITCH_FIT = "/opt/replay/onboard/pitch_fit.py"   # pc2-calib (ops/onboard/pitch_fit.py)
JOBS_DIR = "/opt/replay/jobs/hq"
FFMPEG = "/usr/bin/ffmpeg"                 # system 6.1.1: /opt/ffmpeg7 segfaults on Bunny HLS
STREAM_CDN_DEFAULT = "vz-03425ccd-3d0.b-cdn.net"
STREAM_REFERER = "https://iframe.mediadelivery.net/"
SUB_SIZE = (1536, 432)                     # the Duo 3 sub stream


def _key():
    for line in open("/opt/replay/env"):
        if line.startswith("CONTROL_KEY="):
            return line.split("=", 1)[1].strip()
    return ""


def _auth(k):
    if not k or k != _key():
        raise HTTPException(401)


def _short(cam):
    return cam.strip().replace("camera", "cam")


def _env_value(path, name):
    """The LAST value of name= in path (the env files carry duplicate keys; the last one wins)."""
    val = None
    for line in open(path):
        if line.startswith(name + "="):
            val = line.split("=", 1)[1].strip().strip('"').strip("'")
    return val


def kit_entry(cam):
    """This camera's entry in kits.json, keyed "cam4" or "camera4"."""
    short = _short(cam)
    try:
        kits = json.load(open(KITS_FILE))
    except (OSError, ValueError):
        return {}
    return kits.get(cam) or kits.get(short) or kits.get(short.replace("cam", "camera", 1)) or {}


# ── Replay link ────────────────────────────────────────────────────────────────────────

def _has_link_key(short):
    """setup_camtun_vps1.sh authorised this camera's key (the line ends with ' camN'), as control.py checks."""
    try:
        return any(line.rstrip().endswith(" " + short) for line in open(CAMTUN_KEYS))
    except OSError:
        return False


def _ports(n):
    b = LINK_BASE + 100 * n
    return {"n": n, "baichuan": b + 9, "ssh": b + 22, "rtsp": b + 54, "http": b + 80, "agent": b + 90}


def _link(cam):
    """The ports of a Replay-link kit camera ("via": "link", "link": N, named camN), else None.
    Replay's own cameras are never treated as kit cameras here."""
    short = _short(cam)
    m = re.fullmatch(r"cam(\d{1,3})", short)
    if not m or short in DEFAULT_HOSTS:
        return None
    e = kit_entry(short)
    if e.get("via") != "link":
        return None
    try:
        n = int(e.get("link"))
    except (TypeError, ValueError):
        return None
    if n != int(m.group(1)):
        raise HTTPException(409, "kits.json: %s is on link %d; a link camera must be named cam%d" % (short, n, n))
    return _ports(n)


def _port_open(port, timeout=2.0):
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def _link_up(link):
    """The camera's tunnel is connected right now (its forwards answer on vps1's loopback)."""
    return _has_link_key("cam%d" % link["n"]) and _port_open(link["http"])


def _camera(cam):
    """(host, user, password) for a camera name the app uses ("camera4" or "cam4")."""
    short = _short(cam)
    entry = kit_entry(cam)
    link = _link(cam)
    host = ("127.0.0.1:%d" % link["http"]) if link else (entry.get("host") or DEFAULT_HOSTS.get(short))
    if not host and not entry.get("uid"):
        raise HTTPException(404, "unknown camera")
    password = None
    if entry.get("passFile"):
        try:
            password = json.load(open(entry["passFile"])).get("password")
        except (OSError, ValueError):
            password = None
    pass_env = entry.get("passEnv") or DEFAULT_PASS_ENV.get(short)
    if password is None and pass_env:
        path, _, name = pass_env.partition(":")
        password = _env_value(path, name)
    if password is None and not entry.get("passFile"):
        password = _env_value("/opt/replay/env", "CAM_PASS")
    if not password:
        raise HTTPException(500, "no camera password configured")
    return host or None, entry.get("user", "admin"), password


def _cli(link, user, password, *args, timeout=20):
    """reolink-cli against the link's Baichuan port, password in the environment (never argv). -> data or raises."""
    p = subprocess.run([CLI, "--host", "127.0.0.1:%d" % link["baichuan"], "--user", user, "--gateway-addr", GATEWAY,
                        *args], capture_output=True, timeout=timeout,
                       env={**os.environ, "HOME": "/root", "REOLINK_PASSWORD": password})
    out = p.stdout.decode("utf-8", "replace").strip()
    if not out:
        raise RuntimeError("reolink-cli: no output (rc=%d)" % p.returncode)
    d = json.loads(out.splitlines()[-1])
    if not d.get("ok"):
        e = d.get("error") or {}
        raise RuntimeError("%s: %s" % (e.get("code"), e.get("message")))
    return d.get("data")


def _call(host, cmd, param, token=None, action=None):
    q = f"http://{host}/api.cgi?cmd={cmd}" + (f"&token={token}" if token else "")
    body = {"cmd": cmd, "param": param}
    if action is not None:
        body["action"] = action
    req = urllib.request.Request(q, data=json.dumps([body]).encode(), headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read())[0]


class _Session:
    def __init__(self, cam):
        self.host, self.user, self.password = _camera(cam)
        self.token = None

    def __enter__(self):
        if not self.host:
            raise HTTPException(409, "cloud-only camera")
        try:
            r = _call(self.host, "Login", {"User": {"Version": "0", "userName": self.user, "password": self.password}})
        except OSError as e:
            raise HTTPException(503, "camera unreachable") from e
        if r.get("code") != 0:
            raise HTTPException(502, "camera refused the login")
        self.token = r["value"]["Token"]["name"]
        return self

    def __exit__(self, *exc):
        try:
            _call(self.host, "Logout", {}, token=self.token)
        except Exception:
            pass

    def call(self, cmd, param, action=None):
        return _call(self.host, cmd, param, token=self.token, action=action)


# ── Status ──────────────────────────────────────────────────────────────────────────────

_STATUS_TTL = 15            # seconds: the app polls; the camera has 32 login slots
_status_cache = {}
_status_lock = threading.Lock()


def _amman(ts=None):
    """Camera (Amman, UTC+3) wall time as a naive datetime. Never datetime.now(): vps1 runs Europe/Berlin."""
    import datetime
    return datetime.datetime.utcfromtimestamp((time.time() if ts is None else ts) + 3 * 3600)


def _recording(link, user, password):
    """True when the card holds a file ending in the last ~3 min (the in-progress file's end time moves with
    the clock), False when nothing did for 15 min, None when the camera could not be asked."""
    now = _amman()
    a = now.replace(hour=0, minute=0, second=0) if (now.hour, now.minute) < (0, 15) else _amman(time.time() - 900)
    try:
        d = _cli(link, user, password, "vod", "search", "--from", a.strftime("%Y-%m-%dT%H:%M:%S"),
                 "--to", now.strftime("%Y-%m-%dT23:59:59"), "--stream", "sub", "--limit", "50", timeout=8)
    except Exception:
        return None
    ends = [it.get("endTime") or "" for it in (d or {}).get("items", [])]
    newest = max(ends) if ends else ""
    return bool(newest) and newest >= _amman(time.time() - 180).strftime("%Y-%m-%dT%H:%M:%S")


def _session_status(s, out):
    try:
        link = s.call("GetLocalLink", {}, action=0)
        out["network"] = ((link.get("value") or {}).get("LocalLink") or {}).get("activeLink")
    except Exception:
        pass
    try:
        wifi = s.call("GetWifi", {}, action=0)
        out["ssid"] = ((wifi.get("value") or {}).get("Wifi") or {}).get("ssid")
    except Exception:
        pass
    try:
        sig = s.call("GetWifiSignal", {"channel": 0}, action=0)
        out["signal"] = (sig.get("value") or {}).get("wifiSignal")
    except Exception:
        pass


def _link_status(short, link):
    out = {"online": False, "reason": None, "via": "link", "link": False, "recording": None, "sd": None,
           "firmware": None, "ssid": None, "signal": None, "network": None}
    if not _link_up(link):
        out["reason"] = "offline"          # the camera's tunnel to vps1 is not connected (off, or no internet)
        return out
    out["link"] = True
    try:
        with _Session(short) as s:
            out["online"] = True
            try:
                dev = (s.call("GetDevInfo", {}, action=0).get("value") or {}).get("DevInfo") or {}
                out["firmware"] = dev.get("firmVer")
            except Exception:
                pass
            try:
                hdd = (s.call("GetHddInfo", {}, action=0).get("value") or {}).get("HddInfo") or []
                if hdd and hdd[0].get("capacity"):
                    out["sd"] = {"totalGB": round(hdd[0]["capacity"] / 1024, 1),
                                 "freeGB": round((hdd[0].get("size") or 0) / 1024, 1)}
            except Exception:
                pass
            _session_status(s, out)
            user, password = s.user, s.password
    except HTTPException as e:
        if e.status_code == 502:
            out["reason"] = "login"         # the link is up but the camera refused Replay's password
            return out
        if e.status_code == 503:
            out["reason"] = "offline"
            return out
        raise
    out["recording"] = _recording(link, user, password)
    return out


@router.get("/kit/{cam}/status")
def kit_status(cam: str, x_api_key: str = Header(None)):
    _auth(x_api_key)
    short = _short(cam)
    link = _link(cam)
    if link:
        with _status_lock:
            hit = _status_cache.get(short)
        if hit and time.time() - hit[0] < _STATUS_TTL:
            return hit[1]
        out = _link_status(short, link)
        with _status_lock:
            _status_cache[short] = (time.time(), out)
        return out
    try:
        with _Session(cam) as s:
            out = {"online": True, "ssid": None, "signal": None, "network": None, "link": False,
                   "via": "direct", "recording": None, "sd": None, "firmware": None}
            _session_status(s, out)
            return out
    except HTTPException as e:
        if e.status_code in (502, 503):
            return {"online": False, "reason": "offline", "link": False}
        if e.status_code == 409:
            return {"online": False, "reason": "cloud", "via": "cloud", "link": False}
        raise


# ── Snapshot ────────────────────────────────────────────────────────────────────────────

@router.get("/kit/{cam}/snapshot")
def kit_snapshot(cam: str, q: str = Query("main"), x_api_key: str = Header(None)):
    """q=main (default, what every caller got before): the full-size panorama, 7680x2160 in 8K mode (for marking
    the pitch). q=sub: 1536x432, a few tens of KB."""
    _auth(x_api_key)
    if q not in ("main", "sub"):
        raise HTTPException(400, "q must be main or sub")
    link = _link(cam)
    if link and not _link_up(link):
        raise HTTPException(503, "camera is not connected to Replay right now")
    size = "&width=%d&height=%d" % SUB_SIZE if q == "sub" else ""
    data, kind, err = b"", "", None
    try:
        with _Session(cam) as s:
            url = f"http://{s.host}/cgi-bin/api.cgi?cmd=Snap&channel=0&rs={secrets.token_hex(6)}&token={s.token}{size}"
            try:
                with urllib.request.urlopen(url, timeout=20) as r:
                    data, kind = r.read(), r.headers.get("Content-Type", "")
            except OSError as e:
                err = HTTPException(503, "camera unreachable")
            user, password = s.user, s.password
    except HTTPException as e:
        if not link:
            raise
        err, user, password = e, None, None
    if link and (err or not kind.startswith("image/") or len(data) < 1000):
        # the HTTP snapshot failed on a link camera: the same picture over Baichuan (reolink-cli snapshot)
        if user is None:
            _, user, password = _camera(cam)
        fd, tmp = tempfile.mkstemp(suffix=".jpg")
        os.close(fd)
        try:
            _cli(link, user, password, "snapshot", "--stream", q, "-o", tmp, timeout=25)
            data, kind, err = open(tmp, "rb").read(), "image/jpeg", None
        except Exception:
            pass
        finally:
            os.unlink(tmp)
    if err and not data:
        raise err
    if not kind.startswith("image/") or len(data) < 1000:
        raise HTTPException(502, "camera sent no picture")
    return Response(content=data, media_type="image/jpeg", headers={"Cache-Control": "no-store"})


# ── A new camera, connected from the app ────────────────────────────────────────────────

KITPASS_DIR = "/etc/replay/kitpass"
_UID = re.compile(r"^[A-Z0-9]{12,24}$")


def _write_kits(fn):
    """Read-modify-write kits.json under its lock. fn(kits) changes kits in place and returns a value."""
    import fcntl
    with open(KITS_FILE + ".lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        try:
            kits = json.load(open(KITS_FILE))
        except (OSError, ValueError):
            kits = {}
        out = fn(kits)
        with open(KITS_FILE + ".tmp", "w") as f:
            json.dump(kits, f, indent=1)
        os.replace(KITS_FILE + ".tmp", KITS_FILE)
        return out


def _merge_kitpass(path, fields):
    """Merge fields into a kitpass JSON (0600, atomic). provision.py keeps the camera's uid, link, Wi-Fi and claim
    token in the same file: never write it from scratch."""
    try:
        cur = json.load(open(path))
        if not isinstance(cur, dict):
            raise ValueError("not an object")
    except FileNotFoundError:
        cur = {}
    except (OSError, ValueError):
        raise HTTPException(500, "%s is unreadable: not overwriting it" % os.path.basename(path))
    cur.update(fields)
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(cur, f, indent=1)
    os.replace(path + ".tmp", path)


def _try_login(host, user, password):
    """One login with these details, logged out at once. 409 when the camera refuses them; a camera that does not
    answer is not a reason to refuse (it may be off), so that passes."""
    try:
        r = _call(host, "Login", {"User": {"Version": "0", "userName": user, "password": password}})
    except Exception:
        return False
    if r.get("code") != 0:
        raise HTTPException(409, "The camera refused that password.")
    try:
        _call(host, "Logout", {}, token=r["value"]["Token"]["name"])
    except Exception:
        pass
    return True


@router.post("/kit/{cam}/register")
def kit_register(cam: str, body: dict = Body(...), x_api_key: str = Header(None)):
    """Remember a camera someone set up in the Reolink app: its UID and password.

    vps1 reaches it through Reolink's cloud by UID (kit_preview.py). The password goes to
    /etc/replay/kitpass/<cam>.json (0600), never to kits.json, argv or a log, MERGED into what is
    there (provision.py keeps the uid, link, Wi-Fi and claim token in the same file). Where vps1 has
    an HTTP route to the camera, the new password is tried with a login (logged out) before it is
    saved. Replay's own cameras (cam1-cam3) can't be overwritten from here. A camera on a Replay
    link (2026-12-04) keeps Replay's password: a password change for it is refused (409).
    """
    _auth(x_api_key)
    short = _short(cam)
    if not re.fullmatch(r"cam\d{1,3}", short):
        raise HTTPException(400, "bad camera name")
    if short in DEFAULT_HOSTS:
        raise HTTPException(409, "that camera belongs to Replay")
    uid = re.sub(r"[\s-]", "", str(body.get("uid") or "")).upper()
    user = str(body.get("user") or "admin").strip()
    password = body.get("password")
    if not _UID.fullmatch(uid):
        raise HTTPException(400, "uid")
    if not re.fullmatch(r"[A-Za-z0-9_.@-]{1,32}", user):
        raise HTTPException(400, "user")
    if password is not None and (not isinstance(password, str) or not (1 <= len(password) <= 64) or any(ord(ch) < 32 for ch in password)):
        raise HTTPException(400, "password")
    os.makedirs(KITPASS_DIR, mode=0o700, exist_ok=True)
    pass_file = os.path.join(KITPASS_DIR, short + ".json")
    current = kit_entry(short)
    if current.get("via") == "link":
        if str(current.get("uid") or "").upper() != uid:
            raise HTTPException(409, "This camera is connected to Replay with another ID.")
        if password is not None:
            raise HTTPException(409, "This camera runs Replay's software and uses Replay's password. "
                                     "Its password can't be changed here.")
    if password is not None and current.get("host"):
        # a camera vps1 can reach over HTTP: try the new password before keeping it (one login, logged out)
        _try_login(current["host"], user, password)

    def change(kits):
        for other, entry in kits.items():
            if _short(other) != short and str(entry.get("uid") or "").upper() == uid:
                raise HTTPException(409, "uid in use")
        entry = dict(kits.get(short) or kits.get(short.replace("cam", "camera", 1)) or {})
        on_link = entry.get("via") == "link"
        if on_link and (password is not None or str(entry.get("uid") or "").upper() != uid):
            raise HTTPException(409, "This camera runs Replay's software and uses Replay's password. "
                                     "Its password can't be changed here.")      # changed since the check above
        for k in ("host", "passEnv"):
            entry.pop(k, None)
        if password is not None:
            _merge_kitpass(pass_file, {"password": password})
        elif not os.path.exists(pass_file):
            raise HTTPException(400, "password")
        entry.update({"uid": uid, "user": user, "passFile": pass_file})
        if not on_link:
            entry["via"] = "cloud"
        for k in [k for k in kits if _short(k) == short]:
            kits.pop(k)
        kits[short] = entry
        return on_link
    on_link = _write_kits(change)
    with _status_lock:
        _status_cache.pop(short, None)
    if on_link:
        return {"ok": True, "camera": short, "via": "link"}
    # A preview still running with the old details would keep showing the old camera.
    subprocess.run([SYSTEMCTL, "stop", "--no-block", f"replay-kitpreview@{short}"], timeout=15)
    return {"ok": True, "camera": short}


# ── Provision a camera that runs Replay's firmware (admin) ──────────────────────────────

def _alias_host(short):
    """The host of reolink-cli alias [cameras.<short>], or None (same reading as control.py)."""
    try:
        inside = False
        for line in open(CLI_ALIASES):
            s = line.strip()
            if s.startswith("["):
                inside = s == "[cameras.%s]" % short
            elif inside and s.startswith("host"):
                return s.split("=", 1)[1].strip().strip('"')
    except OSError:
        pass
    return None


def _alias_set(short, host, user, password):
    """Add or update reolink-cli alias <short> -> host, password through stdin. Returns "added" | "updated"."""
    verb = "update" if _alias_host(short) is not None else "add"
    p = subprocess.run([CLI, "device", verb, short, "--host", host, "--user", user, "--password-stdin"],
                       input=(password + "\n").encode(), capture_output=True, timeout=30, env={**os.environ, "HOME": "/root"})
    if p.returncode != 0:
        raise HTTPException(500, "reolink-cli device %s failed (rc %d)" % (verb, p.returncode))
    if _alias_host(short) != host:
        raise HTTPException(500, "reolink-cli alias %s does not point at %s after device %s" % (short, host, verb))
    return "added" if verb == "add" else "updated"


def _read_uid(link, user, password):
    """The camera's own Reolink UID over its link: Baichuan 114, else HTTP GetP2p. None if neither answers."""
    try:
        raw = json.dumps(_cli(link, user, password, "raw", "114", timeout=20))
        m = re.search(r"<uid>([A-Za-z0-9]{12,24})</uid>", raw)
        if m:
            return m.group(1).upper()
    except Exception:
        pass
    host = "127.0.0.1:%d" % link["http"]
    try:
        r = _call(host, "Login", {"User": {"Version": "0", "userName": user, "password": password}})
    except Exception:
        return None
    if r.get("code") != 0:
        return None
    tok = r["value"]["Token"]["name"]
    try:
        v = _call(host, "GetP2p", {}, token=tok, action=0).get("value") or {}
        uid = str((v.get("P2p") or {}).get("uid") or "").upper()
        return uid or None
    except Exception:
        return None
    finally:
        try:
            _call(host, "Logout", {}, token=tok)
        except Exception:
            pass


def _relay_has(n):
    try:
        return any(line.rstrip() == "  link%d:" % n for line in open(RELAY_CFG))
    except OSError:
        return False


@router.post("/kit/{cam}/provision")
def kit_provision(cam: str, body: dict = Body(...), x_api_key: str = Header(None)):
    """A camera flashed with Replay's firmware, already dialling vps1 on link N (setup_camtun_vps1.sh camN has
    authorised its key): check the link is up, read the camera's UID over it, refuse a mismatch, then write the
    reolink-cli alias camN -> 127.0.0.1:<base+9> (password through stdin) and the kits.json entry. Idempotent.
    Password: /etc/replay/kitpass/camN.json when there is one, else Replay's camera password (CAM_PASS)."""
    _auth(x_api_key)
    short = _short(cam)
    m = re.fullmatch(r"cam(\d{1,3})", short)
    if not m:
        raise HTTPException(400, "bad camera name")
    if short in DEFAULT_HOSTS:
        raise HTTPException(409, "that camera belongs to Replay")
    uid = re.sub(r"[\s-]", "", str(body.get("uid") or "")).upper()
    if not _UID.fullmatch(uid):
        raise HTTPException(400, "uid")
    try:
        n = int(body.get("link"))
    except (TypeError, ValueError):
        raise HTTPException(400, "link")
    if n != int(m.group(1)):
        raise HTTPException(400, "a camera on link %d is named cam%d" % (n, n))
    if not _has_link_key(short):
        raise HTTPException(409, "no Replay link key for %s on vps1 (run setup_camtun_vps1.sh %s first)" % (short, short))
    link = _ports(n)
    if not _port_open(link["baichuan"]) or not _port_open(link["http"]):
        raise HTTPException(503, "link %d is not connected right now: is the camera on and online?" % n)
    pass_file = os.path.join(KITPASS_DIR, short + ".json")
    password = None
    if os.path.exists(pass_file):
        try:
            password = json.load(open(pass_file)).get("password")
        except (OSError, ValueError):
            password = None
    password = password or _env_value("/opt/replay/env", "CAM_PASS")
    if not password:
        raise HTTPException(500, "no camera password configured")
    got = _read_uid(link, "admin", password)
    if not got:
        raise HTTPException(502, "could not read the camera's ID over link %d" % n)
    if got != uid:
        raise HTTPException(409, "link %d is camera %s, not %s" % (n, got, uid))

    def change(kits):
        for other, e in kits.items():
            if _short(other) != short and str(e.get("uid") or "").upper() == uid:
                raise HTTPException(409, "uid in use by %s" % _short(other))
        entry = dict(kits.get(short) or kits.get(short.replace("cam", "camera", 1)) or {})
        for k in ("host", "passEnv", "router", "pull"):
            entry.pop(k, None)
        entry.update({"uid": uid, "user": "admin", "via": "link", "link": n})
        if os.path.exists(pass_file):
            entry["passFile"] = pass_file
        else:
            entry.pop("passFile", None)
        for k in [k for k in kits if _short(k) == short]:
            kits.pop(k)
        kits[short] = entry
    try:                                   # refuse a UID in use BEFORE touching the alias (checked again under the lock)
        kits_now = json.load(open(KITS_FILE))
    except (OSError, ValueError):
        kits_now = {}
    for other, e in kits_now.items():
        if _short(other) != short and str(e.get("uid") or "").upper() == uid:
            raise HTTPException(409, "uid in use by %s" % _short(other))
    want = "127.0.0.1:%d" % link["baichuan"]
    alias = "kept" if _alias_host(short) == want else _alias_set(short, want, "admin", password)
    _write_kits(change)
    with _status_lock:
        _status_cache.pop(short, None)
    subprocess.run([SYSTEMCTL, "stop", "--no-block", f"replay-kitpreview@{short}"], timeout=15)   # a cloud preview
    return {"ok": True, "camera": short, "link": n, "uid": uid, "alias": alias, "relay": _relay_has(n),
            "message": None if _relay_has(n) else "the live relay has no path for this link yet: "
                                                  "systemctl restart replay-live-relay"}


# ── Live view ───────────────────────────────────────────────────────────────────────────
# Link cameras: the MediaMTX relay (on demand: the first request starts the camera's RTSP pull, which takes a few
# seconds; it stops 30 s after the last viewer). Cloud cameras: kit_preview.py (neolink through Reolink's relay),
# sub stream only.

PREVIEW_ROOT = "/run/replay-kitpreview"
_PREVIEW_FILE = re.compile(r"^(index\.m3u8|seg_\d{6}\.ts)$")
_RELAY_FILE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
_SESSION = re.compile(r"^[0-9a-fA-F-]{8,64}$")


def _preview_cam(cam):
    short = _short(cam)
    if not re.fullmatch(r"cam\d{1,3}", short):
        raise HTTPException(404, "unknown camera")
    _camera(short)  # 404 for a camera vps1 knows nothing about
    return short


def _preview_touch(short):
    d = os.path.join(PREVIEW_ROOT, short)
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, "access")
    with open(p, "a"):
        os.utime(p, None)


def _preview_state(short):
    active = subprocess.run([SYSTEMCTL, "is-active", f"replay-kitpreview@{short}"], capture_output=True, text=True).stdout.strip()
    try:
        s = json.load(open(os.path.join(PREVIEW_ROOT, short, "state.json")))
    except (OSError, ValueError):
        s = {"state": "starting" if active in ("active", "activating") else "stopped"}
    if active not in ("active", "activating") and s.get("state") in ("starting", "ready"):
        s["state"], s["message"] = "stopped", None
    raw = s.get("message")
    # reason: a stable code for the app ("password" | "offline" | "unreachable" | "relay" | null); message: a sentence
    if raw in ("password", "offline"):
        reason = raw
    elif raw and ("reachable" in raw or "didn't answer" in raw):
        reason = "unreachable"
    else:
        reason = None
    if raw == "password":
        msg = "The camera refused its password. Enter it again under ID & password."
    elif raw == "offline" or (raw is None and s.get("state") != "ready"):
        msg = _PREVIEW_SAY.get("offline" if raw else s.get("state"))
    else:
        msg = raw
    return {"state": s.get("state"), "via": s.get("via"), "message": msg, "reason": reason, "stream": "sub"}


def _stream(stream):
    if stream not in ("sub", "main"):
        raise HTTPException(400, "stream must be sub or main")
    return stream


def _relay_path(link, stream):
    return "link%d%s" % (link["n"], "sub" if stream == "sub" else "")


def _relay_get(path, timeout):
    """GET a relay URL (MediaMTX answers a first playlist request with a cookie-check redirect: followed).
    -> (status, content-type, bytes)."""
    try:
        with urllib.request.urlopen(RELAY + path, timeout=timeout) as r:
            return r.status, r.headers.get("Content-Type", ""), r.read()
    except urllib.error.HTTPError as e:
        return e.code, "", b""
    except (OSError, ValueError):
        return 0, "", b""


# Every state the preview routes return (POST/GET/DELETE /kit/{cam}/preview), each with a plain-words message
# except "ready": link cameras: ready | starting | offline | error; cloud cameras (kit_preview.py): ready | starting |
# failed | stopped; DELETE: stopped. A caller should treat any state it does not know as failed, with a retry.
# Every response also has "reason", a stable code: "password" | "offline" | "unreachable" | "relay" | null.
PREVIEW_STATES = ("ready", "starting", "offline", "error", "failed", "stopped")
_PREVIEW_SAY = {
    "starting": "Starting the live picture. This takes a few seconds.",
    "offline": "The camera isn't connected to Replay right now. Check that it is switched on and has internet.",
    "error": "Live view isn't set up for this camera yet. Ask Replay to finish connecting it.",
    "failed": "The live picture didn't start. Try again.",
    "stopped": "The live picture has stopped.",
}


def _link_preview_state(link, stream, timeout):
    out = {"via": "link", "stream": stream}
    if not _relay_has(link["n"]):
        return {**out, "state": "error", "message": _PREVIEW_SAY["error"], "reason": "relay"}
    if not _link_up(link):
        return {**out, "state": "offline", "message": _PREVIEW_SAY["offline"], "reason": "offline"}
    code, _, data = _relay_get("/%s/index.m3u8" % _relay_path(link, stream), timeout)
    if code == 200 and data.startswith(b"#EXTM3U"):
        return {**out, "state": "ready", "message": None, "reason": None}
    return {**out, "state": "starting", "message": _PREVIEW_SAY["starting"], "reason": None}


@router.post("/kit/{cam}/preview")
def kit_preview_start(cam: str, stream: str = Query("sub"), x_api_key: str = Header(None)):
    """Start the live view if it isn't running (anyone already watching shares it)."""
    _auth(x_api_key)
    stream = _stream(stream)
    link = _link(cam)
    if link:
        return _link_preview_state(link, stream, 8)
    short = _preview_cam(cam)
    if stream != "sub":
        raise HTTPException(409, "full-size live view needs a camera running Replay's software")
    _preview_touch(short)
    state = _preview_state(short)
    if state["state"] not in ("starting", "ready"):
        try:
            os.remove(os.path.join(PREVIEW_ROOT, short, "state.json"))
        except OSError:
            pass
        subprocess.run([SYSTEMCTL, "start", "--no-block", f"replay-kitpreview@{short}"], check=True, timeout=15)
        state = {"state": "starting", "via": None, "message": _PREVIEW_SAY["starting"], "reason": None, "stream": "sub"}
    return state


@router.get("/kit/{cam}/preview")
def kit_preview_status(cam: str, stream: str = Query("sub"), x_api_key: str = Header(None)):
    _auth(x_api_key)
    stream = _stream(stream)
    link = _link(cam)
    if link:
        return _link_preview_state(link, stream, 5)
    short = _preview_cam(cam)
    _preview_touch(short)
    return _preview_state(short)


@router.delete("/kit/{cam}/preview")
def kit_preview_stop(cam: str, stream: str = Query("sub"), x_api_key: str = Header(None)):
    _auth(x_api_key)
    stream = _stream(stream)
    if _link(cam):
        # nothing to stop: the relay drops the camera 30 s after its last viewer
        return {"state": "stopped", "via": "link", "stream": stream, "message": _PREVIEW_SAY["stopped"], "reason": None}
    short = _preview_cam(cam)
    subprocess.run([SYSTEMCTL, "stop", "--no-block", f"replay-kitpreview@{short}"], timeout=15)
    return {"state": "stopped", "stream": "sub", "message": _PREVIEW_SAY["stopped"], "reason": None}


def _tag_stream(playlist, stream):
    """Add stream=<s> to every URI in a relay playlist, so the player's next requests (relative URIs, which drop the
    query string they were loaded with) still say which stream they belong to."""
    def add(uri):
        return uri + ("&" if "?" in uri else "?") + "stream=" + stream
    out = []
    for line in playlist.splitlines():
        if line and not line.startswith("#"):
            line = add(line)
        elif 'URI="' in line:
            line = re.sub(r'URI="([^"]+)"', lambda m: 'URI="%s"' % add(m.group(1)), line)
        out.append(line)
    return "\n".join(out) + "\n"


@router.get("/kit/{cam}/preview/{name}")
def kit_preview_file(cam: str, name: str, stream: str = Query("sub"), session: str = Query(None),
                     x_api_key: str = Header(None)):
    _auth(x_api_key)
    short = _short(cam)
    if not re.fullmatch(r"cam\d{1,3}", short):
        raise HTTPException(404)
    link = _link(cam)
    if link:
        stream = _stream(stream)
        if not _RELAY_FILE.fullmatch(name) or ".." in name:
            raise HTTPException(404)
        q = "?session=" + session if session and _SESSION.fullmatch(session) else ""
        code, kind, data = _relay_get("/%s/%s%s" % (_relay_path(link, stream), name, q), 25)
        if code != 200:
            raise HTTPException(404 if code == 404 else 502, "not ready" if code == 404 else "live view unavailable")
        if name.endswith(".m3u8"):
            data = _tag_stream(data.decode("utf-8", "replace"), stream).encode()
            kind = "application/vnd.apple.mpegurl"
        return Response(content=data, media_type=kind or "application/octet-stream",
                        headers={"Cache-Control": "no-store"})
    if not _PREVIEW_FILE.match(name):
        raise HTTPException(404)
    path = os.path.join(PREVIEW_ROOT, short, "hls", name)
    try:
        data = open(path, "rb").read()
    except OSError:
        raise HTTPException(404, "not ready")
    _preview_touch(short)
    kind = "application/vnd.apple.mpegurl" if name.endswith(".m3u8") else "video/mp2t"
    return Response(content=data, media_type=kind, headers={"Cache-Control": "no-store"})


# ── Mark the pitch: pc2-calib's single fitter, /opt/replay/onboard/pitch_fit.py ─────────
# It resolves the lens itself (lenses/<cam>_<mode>.json, the 8K/4K defaults) from cam + mode, and answers
# {verdict, rmsPx (3840-frame px), fix, fixCode, fixPoint, lengthM, widthM, pitchModel, polylines, ...}: passed to
# the app unchanged. docs/portable-cameras/calibration-2026-12-04.md.

_fits = threading.BoundedSemaphore(2)       # ~10 s of CPU each; vps1 is shared with production
_PITCH_NAMES = ("nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar")   # the contract order


def _num(body, k, lo, hi):
    try:
        v = float(body[k])
    except (KeyError, TypeError, ValueError):
        raise HTTPException(400, "%s is required" % k)
    if not (lo <= v <= hi) or v != v:
        raise HTTPException(400, "%s must be %g-%g" % (k, lo, hi))
    return v


@router.post("/kit/{cam}/pitch-fit")
def kit_pitch_fit(cam: str, body: dict = Body(...), x_api_key: str = Header(None)):
    """The user's dots -> pitch_fit.py's answer, unchanged. Body: {points: [{x,y}] x4|5 in the contract order
    (near-left, far-left, far-right, near-right[, far halfway]), imageWidth, imageHeight, lengthM, widthM,
    mastHeightM, source, mode?}. mode ("8k"|"4k") is needed for a picture that does not name it (a 3840-wide frame
    of the game: see the frame route's X-Recording-Mode); a full-size still names it by its width."""
    _auth(x_api_key)
    short = _short(cam)
    if not re.fullmatch(r"cam\d{1,3}", short):
        raise HTTPException(404, "unknown camera")
    W = int(_num(body, "imageWidth", 320, 16384))
    H = int(_num(body, "imageHeight", 90, 8192))
    L = _num(body, "lengthM", 15, 120)
    Wd = _num(body, "widthM", 10, 90)
    Hc = _num(body, "mastHeightM", 1, 20)
    if Wd >= L:
        raise HTTPException(400, "widthM must be less than lengthM")
    raw = body.get("points")
    if isinstance(raw, dict):
        raw = [raw.get(k) for k in _PITCH_NAMES if raw.get(k) is not None]
    if not isinstance(raw, list) or not 4 <= len(raw) <= 5:
        raise HTTPException(400, "points: the four corners (near left, far left, far right, near right) [+ far halfway]")
    points = []
    for k, p in zip(_PITCH_NAMES, raw):
        try:
            x, y = float(p["x"]), float(p["y"])
        except (KeyError, TypeError, ValueError):
            raise HTTPException(400, "points.%s needs x and y" % k)
        if x != x or y != y:
            raise HTTPException(400, "points.%s needs x and y" % k)
        points.append({"x": x, "y": y})
    req = {"cam": short, "imageWidth": W, "imageHeight": H, "points": points, "lengthM": L, "widthM": Wd,
           "mastHeightM": Hc, "source": body.get("source")}
    if body.get("mode") is not None:
        if body["mode"] not in ("8k", "4k"):
            raise HTTPException(400, "mode must be 8k or 4k")
        req["mode"] = body["mode"]
    if not _fits.acquire(blocking=False):
        raise HTTPException(409, "busy: another pitch is being fitted, try again in a few seconds")
    d = tempfile.mkdtemp(prefix="kit-pitch-")
    try:
        rq, out = os.path.join(d, "req.json"), os.path.join(d, "out.json")
        json.dump(req, open(rq, "w"))
        try:
            r = subprocess.run(["nice", "-n", "5", PY, PITCH_FIT, rq, out], capture_output=True, text=True, timeout=90)
        except subprocess.TimeoutExpired:
            raise HTTPException(504, "the pitch fit took too long")
        if r.returncode == 2:
            try:
                err = json.load(open(out)).get("error")
            except (OSError, ValueError):
                err = None
            raise HTTPException(400, err or "bad request")
        if r.returncode != 0 or not os.path.exists(out):
            raise HTTPException(502, "the pitch fit failed: " + (r.stderr or r.stdout).strip()[-300:])
        return json.load(open(out))
    finally:
        _fits.release()
        subprocess.run(["rm", "-rf", "--", d], check=False)


# ── A frame of a recording (dots after the game) ───────────────────────────────────────

_GUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
_frames = threading.BoundedSemaphore(2)


def _stream_cdn():
    try:
        return _env_value("/opt/replay/env", "BUNNY_STREAM_HOST") or STREAM_CDN_DEFAULT
    except OSError:
        return STREAM_CDN_DEFAULT


def _top_rendition(guid):
    """The media playlist URL of the largest rendition (never the master playlist: ffmpeg would pick for us)."""
    base = "https://%s/%s/" % (_stream_cdn(), guid)
    req = urllib.request.Request(base + "playlist.m3u8", headers={"Referer": STREAM_REFERER})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            master = r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        raise HTTPException(404 if e.code in (403, 404) else 502, "recording not available")
    except OSError:
        raise HTTPException(502, "Bunny did not answer")
    best, area, lines = None, -1, master.splitlines()
    for i, line in enumerate(lines):
        m = re.search(r"RESOLUTION=(\d+)x(\d+)", line)
        if line.startswith("#EXT-X-STREAM-INF") and m and i + 1 < len(lines):
            a = int(m.group(1)) * int(m.group(2))
            if a > area:
                best, area = lines[i + 1].strip(), a
    if not best:
        raise HTTPException(404, "recording not ready")
    return urllib.parse.urljoin(base, best)


_modes = {}                 # video guid -> (checked at, "8k" | "4k" | None)
_MODE_MISS_TTL = 120        # a miss is looked up again after 2 min (the pull may write its JSON later)


def _recording_mode(guid):
    """8k / 4k from the pull job that made this video (sourceGeometry, written by sdpull_cli_job.py for link
    cameras), or None. A 3840-wide frame of an 8K game must be fitted with the 8K lens. Cached per video id: a found
    mode for good, a miss for 2 minutes (the job JSONs are only read again after that)."""
    hit = _modes.get(guid)
    if hit and (hit[1] is not None or time.time() - hit[0] < _MODE_MISS_TTL):
        return hit[1]
    mode = None
    for p in glob.glob(os.path.join(JOBS_DIR, "cam*", "*.json")):
        if os.path.basename(os.path.dirname(p)) in DEFAULT_HOSTS:
            continue
        try:
            d = json.load(open(p))
        except (OSError, ValueError):
            continue
        if d.get("videoId") == guid and d.get("sourceGeometry"):
            mode = "8k" if str(d["sourceGeometry"]).startswith("7680") else "4k"
            break
    if len(_modes) > 5000:
        _modes.clear()
    _modes[guid] = (time.time(), mode)
    return mode


@router.get("/kit/{cam}/frame")
def kit_frame(cam: str, video: str = Query(...), t: float = Query(0.0), x_api_key: str = Header(None)):
    _auth(x_api_key)
    if not re.fullmatch(r"cam\d{1,3}", _short(cam)):
        raise HTTPException(404, "unknown camera")
    video = video.strip().lower()
    if not _GUID.fullmatch(video):
        raise HTTPException(400, "video must be a Bunny video id")
    if not (0 <= t <= 6 * 3600) or t != t:
        raise HTTPException(400, "t must be 0-21600 seconds")
    url = _top_rendition(video)
    if not _frames.acquire(blocking=False):
        raise HTTPException(409, "busy: try again in a few seconds")
    try:
        r = subprocess.run(["nice", "-n", "5", FFMPEG, "-nostdin", "-v", "error",
                            "-headers", "Referer: %s\r\n" % STREAM_REFERER, "-ss", "%.3f" % t, "-i", url,
                            "-frames:v", "1", "-q:v", "2", "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1"],
                           capture_output=True, timeout=90)
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "the frame took too long")
    finally:
        _frames.release()
    if r.returncode != 0 or len(r.stdout) < 1000:
        raise HTTPException(422 if t > 0 else 502, "no frame at %.1f s" % t)
    headers = {"Cache-Control": "no-store"}
    mode = _recording_mode(video)
    if mode:
        headers["X-Recording-Mode"] = mode
    return Response(content=r.stdout, media_type="image/jpeg", headers=headers)


# ── WiFi ────────────────────────────────────────────────────────────────────────────────

@router.post("/kit/{cam}/wifi")
def kit_wifi(cam: str, body: dict = Body(...), x_api_key: str = Header(None)):
    _auth(x_api_key)
    if _short(cam) in DEFAULT_HOSTS:
        raise HTTPException(409, "that camera belongs to Replay")     # cam1-cam3 are production: never from here
    ssid = str(body.get("ssid") or "").strip()
    password = str(body.get("password") or "")
    if not ssid or len(ssid) > 32 or not (8 <= len(password) <= 63):
        raise HTTPException(400, "ssid, and a password of 8-63 characters")
    with _Session(cam) as s:
        cur = s.call("GetWifi", {}, action=1)
        wifi = dict(((cur.get("value") or {}).get("Wifi")) or {})
        wifi["ssid"] = ssid
        wifi["password"] = password
        r = s.call("SetWifi", {"Wifi": wifi})
        if r.get("code") != 0:
            raise HTTPException(502, "camera refused the WiFi change: %s" % json.dumps(r.get("error")))
    # The camera now leaves this network for the new one; there is nothing to read back here.
    return {"ok": True, "ssid": ssid}
