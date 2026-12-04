#!/usr/bin/env python3
"""replayfw: detect, plan, flash and verify Replay firmware on Reolink Duo 3 cameras.

Python 3 standard library only (runs on vps1, a PC, or as the reference for the native app).

Two hardware lines that must never be cross-flashed (see manifest.json):
  NT17  IPC_NT17NA616MPW  (cam3, new cameras)  stock 4989, our pak 5000
  NT15  IPC_NT15NA416MPW  (cam1)               stock 4518, our pak 4891 (v6.4)
cam2's PoE board (IPC_NT15NA416MP) has no build and is refused.

Transports:
  --host http://IP      camera on the same LAN as this machine
  --link N              camera already on Replay firmware, through vps1's 127.0.0.1:<20000+100N+80>

Password: env CAM_PASS, --password-stdin, or --env-file FILE (last CAM_PASS= line). Never argv, never written.

Commands (all print JSON):
  detect   Login -> GetDevInfo -> Logout (+ an unauthenticated SSH banner read). Read-only.
  plan     detect + every safety check; says which pak and NAME it would use, or why it refuses. Read-only.
  check-pak  offline: sha256, size and pak layout of a local file against the manifest.
  flash    plan, then Login -> UpgradePrepare -> chunked upload -> wait down/up -> verify. Needs --confirm-board.
  verify   detect + (with --ssh-key) md5 of the files the build must have.

Exit codes: 0 ok, 2 refused (nothing written), 3 failed, 4 aborted before the point of no return.
"""
import argparse
import hashlib
import json
import os
import re
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_MANIFEST = os.path.join(HERE, "manifest.json")
BOUNDARY = "----WebKitFormBoundaryYkwJBwvTHAd3Nukl"
PAK_MAGIC = 0x32725913
AMMAN_OFFSET_S = 3 * 3600  # Amman is UTC+3 all year; never use the host's local clock (vps1 is Berlin)

EXIT_OK, EXIT_REFUSED, EXIT_FAILED, EXIT_ABORTED = 0, 2, 3, 4


class Refused(Exception):
    """A safety check said no. Nothing was written to the camera."""


class FlashFailed(Exception):
    pass


class CamError(Exception):
    def __init__(self, cmd, code, rsp, detail):
        self.cmd, self.code, self.rsp, self.detail = cmd, code, rsp, detail
        hint = ""
        if rsp == -4:
            hint = " (rspCode -4 'param error': read it as the wrong auth form first)"
        elif rsp == -3:
            hint = " (rspCode -3: the firmware NAME was refused, usually its number is not newer than the running one)"
        elif rsp == -31:
            hint = " (rspCode -31: an upgrade is already prepared; the camera must reboot before another prepare)"
        elif rsp == -6:
            hint = " (rspCode -6: please login first; the session token is gone)"
        super().__init__("%s failed: code=%s rspCode=%s %s%s" % (cmd, code, rsp, detail, hint))


# ---------------------------------------------------------------- manifest / time

def load_manifest(path=None):
    with open(path or DEFAULT_MANIFEST, encoding="utf-8") as f:
        return json.load(f)


def amman_hhmm(now_utc=None):
    t = time.gmtime((time.time() if now_utc is None else now_utc) + AMMAN_OFFSET_S)
    return t.tm_hour * 60 + t.tm_min, time.strftime("%Y-%m-%d %H:%M", t)


def in_windows(windows, now_utc=None):
    mins, _ = amman_hhmm(now_utc)
    for w in windows:
        a, b = w.split("-")
        s = int(a[:2]) * 60 + int(a[3:])
        e = int(b[:2]) * 60 + int(b[3:])
        if s <= mins < e:
            return True
    return False


def parse_build(firmver):
    """'v3.2.0.4989_2509111449' -> 4989"""
    m = re.match(r"^v\d+\.\d+\.\d+\.(\d+)_(\d+)$", firmver or "")
    return int(m.group(1)) if m else None


def name_number(name, hardver):
    m = re.match(r"^" + re.escape(hardver) + r"\.(\d+)_\d+\.", name or "")
    return int(m.group(1)) if m else None


# ---------------------------------------------------------------- transport

class Target:
    """Where the camera is. http_base like http://1.2.3.4:80, ssh (host, port) for the banner/md5 probe."""

    def __init__(self, http_base, ssh_host, ssh_port, kind, link=None):
        self.http_base = http_base.rstrip("/")
        self.ssh_host, self.ssh_port = ssh_host, ssh_port
        self.kind, self.link = kind, link

    @classmethod
    def from_host(cls, host, ssh_port=22):
        if "://" not in host:
            host = "http://" + host
        u = urllib.parse.urlsplit(host)
        if u.scheme != "http" or not u.hostname:
            raise Refused("--host must look like http://IP[:port]")
        return cls("http://%s" % u.netloc, u.hostname, ssh_port, "host")

    @classmethod
    def from_link(cls, n, loopback="127.0.0.1"):
        n = int(n)
        if not 1 <= n <= 99:
            raise Refused("link number must be 1..99")
        base = 20000 + 100 * n
        return cls("http://%s:%d" % (loopback, base + 80), loopback, base + 22, "link", link=n)

    @property
    def key(self):
        if self.kind == "link":
            return "link:%d" % self.link
        return "host:%s" % urllib.parse.urlsplit(self.http_base).hostname

    def describe(self):
        return {"kind": self.kind, "http": self.http_base, "ssh": "%s:%d" % (self.ssh_host, self.ssh_port), "link": self.link}


def _protected(manifest):
    return {k: v for k, v in manifest.get("protected_cameras", {}).items() if not k.startswith("_")}


def _apply_rule(name, p, how, action, now_utc):
    """action: 'read', or 'flash'/'write' (any change to the camera)."""
    if action == "read":
        rule = p.get("read", True)
        if rule is False:
            raise Refused("%s is %s: never contacted. %s" % (how, name, p.get("why")))
        if rule == "windows" and not in_windows(p.get("amman_windows", []), now_utc):
            _, now_s = amman_hhmm(now_utc)
            raise Refused("%s is %s, which may only be contacted in its Amman gaps %s; it is %s Amman now. %s"
                          % (how, name, ", ".join(p.get("amman_windows", [])), now_s, p.get("why")))
        return
    if p.get("write") is False:
        raise Refused("%s is %s: never flashed or written by these tools. %s" % (how, name, p.get("why")))


def check_protected(manifest, target, action, now_utc=None):
    """Address check, before any contact: link N or field LAN IP of a protected camera."""
    host = urllib.parse.urlsplit(target.http_base).hostname
    for name, p in _protected(manifest).items():
        if (target.kind == "link" and target.link in p.get("links", [])) or \
                (target.kind == "host" and host in p.get("hosts", [])):
            _apply_rule(name, p, target.key, action, now_utc)


def check_identity(manifest, det, action, now_utc=None):
    """Identity check, after reading the camera: UID (GetP2p), serial / hardVer (GetDevInfo), wherever it was reached.
    For a change (flash/write) an unknown UID is refused too: we cannot prove it is not a production camera."""
    for name, p in _protected(manifest).items():
        hits = []
        if det.get("uid") and det["uid"] in p.get("uids", []):
            hits.append("UID %s" % det["uid"])
        if det.get("serial") and det["serial"] in p.get("serials", []):
            hits.append("serial %s" % det["serial"])
        if det.get("hardVer") and det["hardVer"] in p.get("hardVers", []):
            hits.append("board %s" % det["hardVer"])
        if hits:
            _apply_rule(name, p, "this camera (%s)" % ", ".join(hits), action, now_utc)
    if action != "read" and not det.get("uid"):
        raise Refused("the camera's UID could not be read (GetP2p), so it cannot be told apart from a production "
                      "camera; not changing it")


class Camera:
    """Minimal Reolink HTTP API client. One session at a time; logout() always in a finally."""

    def __init__(self, target, password, timeout=15):
        self.t = target
        self._pw = password
        self.timeout = timeout
        self.token = None

    def _post(self, cmd, body, token=None, timeout=None, raw=None, ctype="application/json", extra=None):
        q = {"cmd": cmd}
        if token:
            q["token"] = token
        if extra:
            q.update(extra)
        url = self.t.http_base + "/cgi-bin/api.cgi?" + urllib.parse.urlencode(q)
        data = raw if raw is not None else json.dumps(body).encode()
        req = urllib.request.Request(url, data=data, headers={"Content-Type": ctype})
        with urllib.request.urlopen(req, timeout=timeout or self.timeout) as r:
            txt = r.read().decode("utf-8", "replace")
        try:
            return json.loads(txt)
        except ValueError:
            raise CamError(cmd, None, None, "non-JSON reply: %r" % txt[:120])

    @staticmethod
    def _ok(cmd, resp):
        r = resp[0] if isinstance(resp, list) and resp else {}
        code = r.get("code")
        rsp = (r.get("value") or {}).get("rspCode") if code == 0 else (r.get("error") or {}).get("rspCode")
        if code != 0:
            raise CamError(cmd, code, rsp, (r.get("error") or {}).get("detail", ""))
        return r.get("value") or {}

    def login(self):
        if self.token:
            raise RuntimeError("already logged in (never re-login in a loop: it leaks camera sessions)")
        resp = self._post("Login", [{"cmd": "Login", "param": {"User": {"userName": "admin", "password": self._pw}}}])
        self.token = self._ok("Login", resp)["Token"]["name"]
        return self.token

    def logout(self):
        if not self.token:
            return
        tok, self.token = self.token, None
        try:
            self._post("Logout", [{"cmd": "Logout", "param": {}}], token=tok, timeout=8)
        except Exception:  # noqa: BLE001 - camera may be rebooting; the lease expires with the reboot
            pass

    def call(self, cmd, param=None, action=0, timeout=None):
        body = [{"cmd": cmd, "action": action, "param": param or {}}]
        return self._ok(cmd, self._post(cmd, body, token=self.token, timeout=timeout))

    def dev_info(self):
        return self.call("GetDevInfo", {"DevInfo": {"channel": 0}})["DevInfo"]


def http_alive(target, timeout=5):
    """Unauthenticated liveness: api.cgi answers JSON (it says 'please login first'). No session used."""
    url = target.http_base + "/cgi-bin/api.cgi?cmd=GetDevInfo"
    try:
        req = urllib.request.Request(url, data=b'[{"cmd":"GetDevInfo","action":0,"param":{}}]',
                                     headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            json.loads(r.read().decode("utf-8", "replace"))
            return True
    except Exception:  # noqa: BLE001
        return False


def ssh_banner(target, timeout=4):
    try:
        with socket.create_connection((target.ssh_host, target.ssh_port), timeout=timeout) as s:
            s.settimeout(timeout)
            data = b""
            while b"\n" not in data and len(data) < 256:
                chunk = s.recv(256)
                if not chunk:
                    break
                data += chunk
            line = data.split(b"\n", 1)[0].strip()
            return line.decode("ascii", "replace") if line.startswith(b"SSH-") else None
    except Exception:  # noqa: BLE001
        return None


def ssh_md5(target, key_path, paths, timeout=25):
    """Read-only md5sum of files on the camera over its root SSH (our firmware only). Returns {path: md5}."""
    if not key_path:
        return None
    cmd = ["ssh", "-n", "-i", key_path, "-p", str(target.ssh_port), "-o", "BatchMode=yes",
           "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR",
           "-o", "ConnectTimeout=8", "root@%s" % target.ssh_host, "md5sum " + " ".join(paths)]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout).stdout
    except Exception:  # noqa: BLE001
        return None
    res = {}
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and re.fullmatch(r"[0-9a-f]{32}", parts[0]):
            res[parts[1]] = parts[0]
    return res


# ---------------------------------------------------------------- pak files

def pak_layout_family(path, manifest):
    """Which board family's CRC formula reproduces this pak's header CRC (NT15 / NT17 / None)."""
    with open(path, "rb") as f:
        head = f.read(4096)
        if len(head) < 2300 or int.from_bytes(head[0:4], "little") != PAK_MAGIC:
            return None
        want = int.from_bytes(head[8:12], "little")
        seen = set()
        for board in manifest["boards"].values():
            lay = board.get("pak_layout")
            if not lay or board["family"] in seen:
                continue
            seen.add(board["family"])
            crc = 0xffffffff
            f.seek(lay["crc_tail_from"])
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                crc = zlib.crc32(b, crc)
            crc = zlib.crc32(b"\x02" + b"\x00" * 7, crc)
            crc = zlib.crc32(head[24:lay["table_end"]], crc) ^ 0xffffffff
            if crc == want:
                return board["family"]
    return None


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for b in iter(lambda: f.read(1 << 20), b""):
            h.update(b)
    return h.hexdigest()


def identify_pak(path, manifest):
    """sha256, size, layout family and which manifest entry (board, role) the file is."""
    info = {"path": path, "size": os.path.getsize(path), "sha256": sha256_file(path),
            "layout_family": pak_layout_family(path, manifest), "matches": []}
    for hv, b in manifest["boards"].items():
        for role, e in [("build", b.get("build"))] + [("recovery", r) for r in b.get("recovery", [])]:
            if e and e.get("sha256") == info["sha256"]:
                info["matches"].append({"board": hv, "role": role, "file": e["file"], "size_ok": e["size"] == info["size"]})
    return info


def check_pak_for_board(path, manifest, hardver, role="build"):
    """Refuse unless the file is exactly the manifest's pak for this board (sha256 + size + layout family)."""
    board = manifest["boards"][hardver]
    info = identify_pak(path, manifest)
    fam = info["layout_family"]
    if fam is None:
        raise Refused("%s is not a valid Duo 3 pak (magic or CRC does not match any known layout)" % path)
    if fam != board["family"]:
        raise Refused("%s has the %s pak layout; the camera is %s (%s). Cross-flashing is refused."
                      % (os.path.basename(path), fam, board["family"], hardver))
    mine = [m for m in info["matches"] if m["board"] == hardver and (role is None or m["role"] == role)]
    if not mine:
        other = ", ".join("%s %s" % (m["board"], m["role"]) for m in info["matches"]) or "nothing in the manifest"
        raise Refused("%s (sha256 %s…) is not the %s pak for %s; it is %s"
                      % (os.path.basename(path), info["sha256"][:12], role, hardver, other))
    if not mine[0]["size_ok"]:
        raise Refused("%s size differs from the manifest" % path)
    return info


# ---------------------------------------------------------------- detect / plan

def detect(target, password, manifest, key_path=None, now_utc=None, md5_probe=None):
    check_protected(manifest, target, "read", now_utc)
    cam = Camera(target, password)
    cam.login()
    try:
        di = cam.dev_info()
        try:
            uid = (cam.call("GetP2p").get("P2p") or {}).get("uid")
        except CamError:
            uid = None
    finally:
        cam.logout()
    hv = di.get("hardVer")
    banner = ssh_banner(target)
    board = manifest["boards"].get(hv)
    out = {
        "target": target.describe(),
        "hardVer": hv, "detail": di.get("detail"), "model": di.get("model"), "itemNo": di.get("itemNo"),
        "firmVer": di.get("firmVer"), "build": parse_build(di.get("firmVer")), "name": di.get("name"),
        "uid": uid, "serial": di.get("serial"),
        "board_known": bool(board), "family": board.get("family") if board else None,
        "ssh_banner": banner,
        "replay_firmware": bool(banner and banner.startswith("SSH-2.0-dropbear")) or target.kind == "link",
        "replay_evidence": [],
        "running_build": None,
    }
    if banner and banner.startswith("SSH-2.0-dropbear"):
        out["replay_evidence"].append("root SSH (dropbear) answers on %d: stock Reolink has no SSH" % target.ssh_port)
    if target.kind == "link":
        out["replay_evidence"].append("reached over Replay link %d: only our firmware dials vps1" % target.link)
    if di.get("detail") and hv and not di["detail"].startswith(hv):
        out["warning"] = "detail %s does not start with hardVer %s" % (di["detail"], hv)
    check_identity(manifest, out, "read", now_utc)
    if board and board.get("build") and (key_path or md5_probe) and out["replay_firmware"]:
        want = board["build"]["expected_files_md5"]
        got = md5_probe() if md5_probe else ssh_md5(target, key_path, list(want))
        if got is not None:
            out["files_md5"] = got
            dev = got.get("/mnt/app/device")
            out["running_build"] = board.get("known_devices_md5", {}).get(dev, "unknown device md5 %s" % dev)
            out["is_current_build"] = all(got.get(p) == m for p, m in want.items())
    return out


def plan(det, manifest, board_override=None, pak_path=None, throughput_mbps=None, target=None, reflash=False,
         now_utc=None):
    """Every safety check before a flash. Returns a plan dict; raises Refused with the reason."""
    hv = det["hardVer"]
    if target is not None:
        check_protected(manifest, target, "flash", now_utc)
    check_identity(manifest, det, "flash", now_utc)
    if hv not in manifest["boards"]:
        raise Refused("unknown board %r: no Replay build for it. Known: %s" % (hv, ", ".join(manifest["boards"])))
    board = manifest["boards"][hv]
    if board.get("unsupported"):
        raise Refused("%s: %s" % (hv, board["unsupported"]))
    if board_override and board_override != hv:
        raise Refused("refusing the %s pak for a %s camera (%s vs %s): never cross-flash"
                      % (board_override, hv, manifest["boards"].get(board_override, {}).get("family", "?"),
                         board["family"]))
    if det.get("detail") and not det["detail"].startswith(hv):
        raise Refused("GetDevInfo detail %r does not match hardVer %r; not flashing an inconsistent camera"
                      % (det["detail"], hv))
    build = det.get("build")
    if build is None:
        raise Refused("cannot parse firmVer %r" % det.get("firmVer"))
    if build > board["base_build"]:
        raise Refused(
            "camera runs %s, newer than our base %s. Our pak would need a NAME above %d to pass the camera's version "
            "gate and would then DOWNGRADE loader/kernel/rootfs to %d on a unit with no serial recovery. Not allowed. "
            "Needed: rebuild our app changes on the %d stock pak (download it from Reolink, port the device patches, "
            "new manifest entry), or prove a downgrade path on a bench unit first."
            % (det.get("firmVer"), board["base_firmver"], build, board["base_build"], build))
    if build < board["min_from_build"]:
        raise Refused("camera runs %s, older than the oldest tested starting point (%d). Untested; update it to "
                      "stock %s with Reolink's own tools first." % (det.get("firmVer"), board["min_from_build"],
                                                                     board["base_firmver"]))
    if det.get("is_current_build") and not reflash:
        raise Refused("camera already runs this build (file md5s match); nothing to do")
    if det.get("replay_firmware") and det.get("is_current_build") is None:
        raise Refused("the camera runs Replay firmware but its build could not be read (no --ssh-key, or the md5 read "
                      "failed), so a flash could not be proven afterwards and might repeat the running build. Give the "
                      "fleet key with --ssh-key. Only a camera proven stock (no Replay SSH, not on a link) is flashed "
                      "without it.")
    b = board["build"]
    n = max(board["name_min"], build + 1)
    name = board["name_template"].format(n=n)
    p = {
        "hardVer": hv, "family": board["family"], "from_firmVer": det.get("firmVer"),
        "replay_firmware_now": det.get("replay_firmware"),
        "action": "update Replay firmware" if det.get("replay_firmware") else "first install of Replay firmware",
        "pak": b["file"], "pak_sha256": b["sha256"], "pak_size": b["size"], "internal_version": b["internal_version"],
        "flash_name": name, "name_number": n,
        "chunk_bytes": board["chunk_bytes"], "chunks": -(-b["size"] // board["chunk_bytes"]),
        "budget_s": board["upload_budget_s"],
        "expected_after": {"hardVer": hv, "firmVer": b["expected_firmver"], "files_md5": b["expected_files_md5"],
                           "marker": b["replay_marker"]},
        "recovery_pak": board["recovery"][0]["file"],
        "notes": [board.get("budget_note"), board.get("name_note")],
    }
    if pak_path:
        p["pak_check"] = check_pak_for_board(pak_path, manifest, hv, role="build")
        p["pak_path"] = pak_path
    if throughput_mbps:
        proj = b["size"] * 8 / (throughput_mbps * 1e6)
        p["projected_upload_s"] = round(proj, 1)
        if proj > board["upload_budget_s"] * 0.9:
            raise Refused("projected upload %.0f s at %.2f Mbit/s exceeds 90%% of the %d s budget for %s (%s). "
                          "Flash on a faster network (LAN bench flash)." % (proj, throughput_mbps,
                                                                            board["upload_budget_s"], hv,
                                                                            board.get("budget_note", "")))
        p["budget"] = "ok: %.0f s of %d s" % (proj, board["upload_budget_s"])
    else:
        p["budget"] = ("unchecked before the flash: the flash measures the real rate and aborts before the final "
                       "chunk if the projection exceeds %d s" % board["upload_budget_s"])
    return p


# ---------------------------------------------------------------- flash / verify

def _noop(_msg):
    pass


def wait_reboot(target, down_timeout, up_timeout, poll, log, state_unknown=False):
    """Must SEE the camera go down and then come back. Returns seconds until back."""
    t0 = time.time()
    while http_alive(target, timeout=min(5, poll + 2)):
        if time.time() - t0 > down_timeout:
            if state_unknown:
                raise FlashFailed("STATE UNKNOWN: the final chunk got error replies and the camera did not reboot "
                                  "within %d s. It may or may not have taken the image. Do not power-cycle; run "
                                  "replayfw.py verify (with --ssh-key) before anything else; a new UpgradePrepare "
                                  "may return -31 until it reboots." % down_timeout)
            raise FlashFailed("camera never went down within %d s after the upload: the image was not taken "
                              "(it rejects incomplete or bad images and keeps its old firmware)" % down_timeout)
        time.sleep(poll)
    log("camera went down after %.0f s" % (time.time() - t0))
    t1 = time.time()
    while not http_alive(target, timeout=min(5, poll + 2)):
        if time.time() - t1 > up_timeout:
            raise FlashFailed("camera did not come back within %d s after going down. Do NOT power-cycle during a "
                              "flash; wait longer, then use the recovery pak if its HTTP API returns." % up_timeout)
        time.sleep(poll)
    log("camera answering again after %.0f s down" % (time.time() - t1))
    return time.time() - t0


def verify(target, password, manifest, hardver, key_path=None, before=None, md5_probe=None, settle=0):
    """Proof that the camera now runs our build. 'proven' only on file md5s, or on stock->Replay with the SSH marker."""
    board = manifest["boards"][hardver]
    b = board["build"]
    time.sleep(settle)
    det = None
    last = None
    for _ in range(3):  # three separate sessions at most, each logged out
        try:
            det = detect(target, password, manifest)
            break
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(5)
    if det is None:
        raise FlashFailed("camera answers HTTP but GetDevInfo failed: %s" % last)
    res = {"detect": det, "checks": {}, "proven": False}
    c = res["checks"]
    c["hardVer"] = det["hardVer"] == hardver
    c["firmVer"] = det["firmVer"] == b["expected_firmver"]
    c["marker"] = bool(det.get("ssh_banner") and det["ssh_banner"].startswith(b["replay_marker"]))
    probe = md5_probe or (lambda: ssh_md5(target, key_path, list(b["expected_files_md5"])))
    got = probe()
    if got is not None:
        res["files_md5"] = got
        c["files_md5"] = all(got.get(p) == m for p, m in b["expected_files_md5"].items())
    if not c["hardVer"]:
        raise FlashFailed("camera came back as %r, expected %r" % (det["hardVer"], hardver))
    if "files_md5" in c:
        res["proven"] = c["files_md5"] and c["firmVer"]
        res["proof"] = "file md5s" if res["proven"] else "file md5s DO NOT match: came back on other firmware"
    elif before is not None and not before.get("replay_firmware") and c["marker"] and c["firmVer"]:
        res["proven"] = True
        res["proof"] = "was stock (no SSH), now our root SSH answers and firmVer matches; md5 not read (no key)"
    else:
        res["proof"] = ("not proven: no SSH key to read file md5s, and the SSH marker cannot tell builds apart "
                        "on a camera that already ran Replay firmware")
    if before is not None and not before.get("replay_firmware") and not c["marker"]:
        res["proven"] = False
        res["proof"] = "came back WITHOUT our SSH: still on its old (stock) firmware"
    return res


def flash(target, password, manifest, pak_path, confirm_board, throughput_mbps=None, key_path=None,
          log=_noop, now_utc=None, md5_probe=None, down_timeout=240, up_timeout=900, poll=5,
          min_sample_chunks=20, chunk_retries=6, settle=20):
    """Flash our build. Returns a result dict; raises Refused (nothing written), FlashFailed."""
    check_protected(manifest, target, "flash", now_utc)
    if not pak_path or not os.path.isfile(pak_path):
        raise Refused("pak file not found: %r" % pak_path)
    det = detect(target, password, manifest, key_path=key_path, now_utc=now_utc, md5_probe=md5_probe)
    log("camera: %s %s (%s), replay firmware now: %s" % (det["hardVer"], det["firmVer"], det["model"],
                                                         det["replay_firmware"]))
    if confirm_board != det["hardVer"]:
        raise Refused("--confirm-board %r does not equal the camera's hardVer %r" % (confirm_board, det["hardVer"]))
    p = plan(det, manifest, pak_path=pak_path, throughput_mbps=throughput_mbps, target=target, now_utc=now_utc)
    log("plan ok: %s as %s, %d chunks of %d B, budget %d s" % (p["pak"], p["flash_name"], p["chunks"],
                                                              p["chunk_bytes"], p["budget_s"]))
    board = manifest["boards"][det["hardVer"]]
    size, chunk, budget, name = p["pak_size"], p["chunk_bytes"], p["budget_s"], p["flash_name"]
    n = p["chunks"]
    result = {"plan": p, "before": det, "stage": "login"}

    cam = Camera(target, password, timeout=60)
    cam.login()
    rebooting = False
    try:
        result["stage"] = "prepare"
        try:
            cam.call("UpgradePrepare", {"restoreCfg": 0, "fileName": name}, timeout=20)
        except CamError as e:
            raise Refused("UpgradePrepare refused, nothing flashed: %s" % e)
        t0 = time.time()
        log("UpgradePrepare accepted (%s); the clock is running: %d s budget" % (name, budget))
        result["stage"] = "upload"
        q = {"cmd": "Upgrade", "token": cam.token, "clearConfig": 0, "file": "upgrade-package"}
        url = target.http_base + "/cgi-bin/api.cgi?" + urllib.parse.urlencode(q)
        uid = str(uuid.uuid4())
        with open(pak_path, "rb") as f:
            for c in range(n):
                part = f.read(chunk)
                fn = "%s&%s&%d&%d" % (name, uid, c, size)
                body = ("--%s\r\nContent-Disposition: form-data; name=upgrade-package; filename=%s\r\n"
                        "Content-Type: application/octet-stream\r\n\r\n" % (BOUNDARY, fn)).encode() + part + \
                    ("\r\n--%s--\r\n" % BOUNDARY).encode()
                last = c == n - 1
                ok = False
                for attempt in range(1, chunk_retries + 1):
                    if not last and time.time() - t0 > budget:
                        raise FlashFailed("ABORT: %d s budget spent at chunk %d/%d; the camera rejects the "
                                          "incomplete image and reboots on its old firmware" % (budget, c + 1, n))
                    try:
                        req = urllib.request.Request(url, data=body, headers={
                            "Content-Type": "multipart/form-data; boundary=%s" % BOUNDARY})
                        with urllib.request.urlopen(req, timeout=60) as r:
                            txt = r.read().decode("utf-8", "replace")
                    except Exception as e:  # noqa: BLE001
                        if last:
                            log("final chunk: connection ended (%s): camera is probably flashing; md5 decides"
                                % e.__class__.__name__)
                            result["final_chunk_dropped"] = True
                            ok = True
                            break
                        log("chunk %d/%d try %d: %s, retrying" % (c + 1, n, attempt, e.__class__.__name__))
                        if attempt < chunk_retries:
                            time.sleep(min(attempt, 3))
                        continue
                    if "please login first" in txt:
                        raise FlashFailed("session lost at chunk %d/%d (not re-logging in: it would leak sessions "
                                          "and the prepared upgrade is gone)" % (c + 1, n))
                    try:
                        Camera._ok("Upgrade", json.loads(txt))
                        ok = True
                        break
                    except (ValueError, CamError) as e:
                        log("chunk %d/%d try %d: %s" % (c + 1, n, attempt, str(e)[:120]))
                        if attempt < chunk_retries:
                            time.sleep(min(attempt, 3))
                if not ok and last:
                    # every byte has been sent; an error reply on the final chunk does not tell us what the camera
                    # did with the image. Never claim "kept old firmware" here: the reboot watch and verify decide.
                    result["final_chunk_error"] = True
                    result["outcome"] = "unknown until verified"
                    log("final chunk %d/%d got error replies %d times: state UNKNOWN, watching for a reboot and "
                        "verifying" % (c + 1, n, chunk_retries))
                    ok = True
                if not ok:
                    raise FlashFailed("chunk %d/%d failed after %d tries; aborting before the final chunk (the camera "
                                      "keeps its old firmware)" % (c + 1, n, chunk_retries))
                el = time.time() - t0
                if not last and c + 1 >= min(min_sample_chunks, n - 1):
                    proj = el / (c + 1) * n
                    if c + 1 == min(min_sample_chunks, n - 1):
                        log("rate: %d chunks in %.1f s, projected %.0f s of %d s" % (c + 1, el, proj, budget))
                        result["projected_s"] = round(proj, 1)
                    if proj > budget:
                        raise FlashFailed("ABORT: projected %.0f s > %d s budget after %d/%d chunks; the incomplete "
                                          "image is rejected and the camera reboots on its old firmware"
                                          % (proj, budget, c + 1, n))
                if c % 50 == 0 or last:
                    log("chunk %d/%d ok at %.0f s" % (c + 1, n, el))
        result["upload_s"] = round(time.time() - t0, 1)
        rebooting = True
        cam.token = None  # the reboot ends the session; do not send Logout into a flashing camera
    except FlashFailed as e:
        result["stage_failed"] = result["stage"]
        result["error"] = str(e)
        if result["stage"] == "upload":
            result["aborted_before_final_chunk"] = True
            result["note"] = ("UpgradePrepare stopped the recorder. %s keeps its old firmware and reboots by "
                              "itself (NT17 watchdog ~5 min); a new UpgradePrepare returns -31 until it has."
                              % det["hardVer"])
        e.result = result
        raise
    finally:
        if not rebooting:
            cam.logout()
    try:
        result["stage"] = "reboot"
        log("upload done in %.0f s; waiting for the camera to go down and come back" % result["upload_s"])
        result["reboot_s"] = round(wait_reboot(target, down_timeout, up_timeout, poll, log,
                                               state_unknown=bool(result.get("final_chunk_error"))), 1)
        result["stage"] = "verify"
        v = verify(target, password, manifest, det["hardVer"], key_path=key_path, before=det, md5_probe=md5_probe,
                   settle=settle)
        result["verify"] = v
        result["stage"] = "done"
        if not v["proven"]:
            raise FlashFailed("camera came back but the new firmware is NOT proven: %s" % v["proof"])
    except FlashFailed as e:
        e.result = result
        raise
    return result


# ---------------------------------------------------------------- CLI

def read_password(args):
    if getattr(args, "password_stdin", False):
        pw = sys.stdin.readline().rstrip("\r\n")
    elif os.environ.get("CAM_PASS"):
        pw = os.environ["CAM_PASS"]
    elif getattr(args, "password_file", None):
        with open(args.password_file, encoding="utf-8") as f:
            pw = json.load(f).get("password")
    elif getattr(args, "env_file", None):
        pw = None
        with open(args.env_file, encoding="utf-8") as f:
            for line in f:
                if line.startswith("CAM_PASS="):
                    pw = line.split("=", 1)[1].strip().strip('"').strip("'")
    else:
        pw = None
    if not pw:
        raise Refused("no camera password: set CAM_PASS, use --password-stdin, or --env-file")
    return pw


def make_target(args):
    if bool(args.host) == bool(args.link):
        raise Refused("give exactly one of --host http://IP or --link N")
    return Target.from_link(args.link) if args.link else Target.from_host(args.host, ssh_port=args.ssh_port)


def main(argv=None):
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument("--manifest", default=DEFAULT_MANIFEST)
    common.add_argument("--host", help="http://IP of a camera on this LAN")
    common.add_argument("--link", type=int, help="Replay link number N (vps1 127.0.0.1:20000+100N+80)")
    common.add_argument("--password-stdin", action="store_true")
    common.add_argument("--env-file", help="read CAM_PASS from this env file at runtime (e.g. /opt/replay/env)")
    common.add_argument("--password-file", help="JSON file with {\"password\"} (0600), e.g. /run/replay-unbox/<UID>.json")
    common.add_argument("--ssh-port", type=int, default=22, help="camera SSH port for --host (a forwarded port in jump mode)")
    common.add_argument("--ssh-key", help="existing SSH identity for read-only md5 checks on our firmware")
    ap = argparse.ArgumentParser(prog="replayfw", description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("detect", parents=[common])
    pp = sub.add_parser("plan", parents=[common])
    pp.add_argument("--board", help="force a board's pak (refused unless it equals the camera's hardVer)")
    pp.add_argument("--pak", help="local pak file to check against the manifest")
    pp.add_argument("--throughput-mbps", type=float)
    pp.add_argument("--reflash", action="store_true")
    ck = sub.add_parser("check-pak", parents=[common])
    ck.add_argument("pak")
    ck.add_argument("--board", help="also refuse unless it is this board's build pak")
    fp = sub.add_parser("flash", parents=[common])
    fp.add_argument("--pak", required=True)
    fp.add_argument("--confirm-board", required=True, help="type the camera's hardVer to confirm")
    fp.add_argument("--throughput-mbps", type=float)
    sub.add_parser("verify", parents=[common])
    args = ap.parse_args(argv)
    manifest = load_manifest(args.manifest)

    def out(obj, code):
        print(json.dumps(obj, indent=2, sort_keys=False))
        return code

    try:
        if args.cmd == "check-pak":
            if args.board:
                return out(check_pak_for_board(args.pak, manifest, args.board), EXIT_OK)
            return out(identify_pak(args.pak, manifest), EXIT_OK)
        target = make_target(args)
        if args.cmd in ("detect", "plan", "verify"):
            check_protected(manifest, target, "read")
        pw = read_password(args)
        if args.cmd == "detect":
            return out(detect(target, pw, manifest, key_path=args.ssh_key), EXIT_OK)
        if args.cmd == "plan":
            det = detect(target, pw, manifest, key_path=args.ssh_key)
            try:
                p = plan(det, manifest, board_override=args.board, pak_path=args.pak,
                         throughput_mbps=args.throughput_mbps, reflash=args.reflash)
            except Refused as e:
                return out({"detect": det, "refused": str(e)}, EXIT_REFUSED)
            try:
                check_protected(manifest, target, "flash")
            except Refused as e:
                p["flash_blocked_for_this_target"] = str(e)
            return out({"detect": det, "plan": p}, EXIT_OK)
        if args.cmd == "verify":
            det = detect(target, pw, manifest)
            if det["hardVer"] not in manifest["boards"] or not manifest["boards"][det["hardVer"]].get("build"):
                return out({"detect": det, "refused": "no Replay build for %s" % det["hardVer"]}, EXIT_REFUSED)
            v = verify(target, pw, manifest, det["hardVer"], key_path=args.ssh_key)
            return out(v, EXIT_OK if v["proven"] else EXIT_FAILED)
        if args.cmd == "flash":
            def log(m):
                print("[%s] %s" % (time.strftime("%H:%M:%SZ", time.gmtime()), m), file=sys.stderr, flush=True)
            r = flash(target, pw, manifest, args.pak, args.confirm_board, throughput_mbps=args.throughput_mbps,
                      key_path=args.ssh_key, log=log)
            return out(r, EXIT_OK)
    except Refused as e:
        return out({"refused": str(e)}, EXIT_REFUSED)
    except FlashFailed as e:
        code = EXIT_ABORTED if str(e).startswith("ABORT") else EXIT_FAILED
        return out({"failed": str(e)}, code)
    except (CamError, urllib.error.URLError, OSError) as e:
        return out({"failed": "%s: %s" % (e.__class__.__name__, e)}, EXIT_FAILED)
    return EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main())
