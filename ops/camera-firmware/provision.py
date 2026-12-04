#!/usr/bin/env python3
"""provision.py: turn a freshly flashed Replay camera into a sellable unit (bench provisioning). Stdlib only.

Runs ON vps1, so the fleet SSH key and every secret stay there. The bench PC that flashed the camera
(replayfw.py flash + verify) forwards the camera's SSH and HTTP ports to vps1's loopback:

    bench PC:  ssh -N -R 127.0.0.1:19022:<camera-ip>:22 -R 127.0.0.1:19080:<camera-ip>:80 root@169.58.73.17
    vps1:      CAM_PASS=… python3 -I provision.py --cam-host 127.0.0.1 --ssh-port 19022 --http-port 19080 \
                   --fleet-key /root/.ssh/<fleet key> [--dry-run]

A camera already on a Replay link can be checked with --link N (ports 20000+100N+22 / +80).

Steps (each checks the real state first, so a rerun skips what is done and resumes where it stopped):
  preflight      our firmware (boot hook + device md5 from manifest), NT17 board, UID (GetP2p)
  link-number    camera's own CAMN, else the number reserved for this UID, else --link-number, else the next free >= 10
  reserve        /etc/replay/kitpass/camN.json (mode 600): the camera's OWN admin password (generated), uid,
                 Wi-Fi name/password, claim token
  camera-files   /mnt/para/replay/{tun.sh,tun_start.sh,tun.conf,tunhome/.ssh/known_hosts} (vps1 host key pinned)
  camera-key     the camera's own ed25519 link key, generated ON the camera (dropbearkey); only the public half leaves
  camera-keeper  /mnt/para/replay_keeper.sh starts the link every 45 s (created, or 2 lines appended once)
  admin-password ModifyUser: replace the bench password with the camera's own; used for everything after
  vps-camtun     /root/setup_camtun_vps1.sh camN "<pubkey>" (its own backup; the key may only open camN's ports)
  autoupgrade    Reolink auto-update off (SetAutoUpgrade enable 0, read back)
  link-up        wait for vps1 127.0.0.1:<base+9> and <base+80>
  vps-alias      reolink-cli alias camN -> 127.0.0.1:<base+9>, password via --password-stdin
  vps-kits       /etc/replay/kits.json camN = {"uid","user","via":"link","link":N,"passFile"} (backup first)
  verify         over the link: UID matches, snapshot is a JPEG, recordings list (reolink-cli vod search, else shell)
  wifi           LAST: camera Wi-Fi -> "Replay-<code>" + per-camera password (the camera then leaves the bench Wi-Fi)
                 verified only when link N drops and comes back with the same UID and the new SSID
  sticker        claim token, UID, Wi-Fi name + password, QR payload /kit?k=<token>, JSON line for the app

--dry-run reads everything and prints each command it WOULD run; it writes nothing anywhere.
cam1, cam2 and cam3 are production: refused by link number AND by identity (UID/serial/board from the manifest),
whatever port they are reached on. The bench password is never stored; only the camera's own password is.
"""
import argparse
import datetime
import hashlib
import http.client
import json
import os
import re
import secrets
import shlex
import socket
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import replayfw as fw  # noqa: E402

VPS1_IP = "169.58.73.17"
PROTECTED_LINKS = {1, 2, 3}
FIRST_FREE = 10
LIB = "LD_LIBRARY_PATH=/lib:/usr/lib:/usr/local/lib:/mnt/app"
R = "/mnt/para/replay"
KEEPER = "/mnt/para/replay_keeper.sh"
KEEPER_LINES = ["# Replay link to vps1 (provision.py; off: touch /mnt/para/replay/tun_disable)",
                "[ -x /mnt/para/replay/tun_start.sh ] && /mnt/para/replay/tun_start.sh"]
WIFI_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789"
ADMIN_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"


class Stop(Exception):
    """A step refused or failed; nothing after it runs."""


def base(n):
    return 20000 + 100 * n


def stamp():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d-%H%M%S")


def link_files(n, host_key_line):
    with open(os.path.join(HERE, "camera-link", "tun.sh"), encoding="utf-8") as f:
        tun = f.read()
    with open(os.path.join(HERE, "camera-link", "tun_start.sh"), encoding="utf-8") as f:
        start = f.read()
    return {
        R + "/tun.sh": (tun, "755"),
        R + "/tun_start.sh": (start, "755"),
        R + "/tun.conf": ("HOST=%s\nCAMN=%d\n" % (VPS1_IP, n), "600"),
        R + "/tunhome/.ssh/known_hosts": ("%s %s\n" % (VPS1_IP, host_key_line), "600"),
    }


def md5s(text):
    return hashlib.md5(text.encode()).hexdigest()


# ---------------------------------------------------------------- the camera's root shell

class CamShell:
    """Root shell on our firmware over SSH. Reads always run; writes are recorded instead in dry-run."""

    def __init__(self, host, port, key, dry=False, would=None):
        self.host, self.port, self.key, self.dry = host, port, key, dry
        self.would = would if would is not None else []

    def _ssh(self):
        return ["ssh", "-i", self.key, "-p", str(self.port), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
                "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10",
                "root@%s" % self.host]

    def sh(self, cmd, data=None, write=False, timeout=60):
        if write and self.dry:
            self.would.append("camera$ " + cmd + ("   <<< %d bytes" % len(data) if data else ""))
            return ""
        args = self._ssh() + [cmd]
        if data is None:
            args.insert(1, "-n")
        p = subprocess.run(args, input=data, capture_output=True, text=True, timeout=timeout)
        out = "\n".join(l for l in p.stdout.splitlines() if "REPLAYDIAG" not in l)
        if p.returncode != 0 and write:
            raise Stop("camera command failed (rc %d): %s: %s" % (p.returncode, cmd[:80], p.stderr.strip()[:200]))
        return out

    def state(self):
        cmd = ("R=%s; "
               "echo hook=$(grep -c replay_keeper /mnt/app/do_before_app 2>/dev/null); "
               "echo keeper=$([ -f %s ] && echo yes || echo no); "
               "echo keeperline=$(grep -c tun_start.sh %s 2>/dev/null); "
               "echo camn=$(sed -n 's/^CAMN=//p' $R/tun.conf 2>/dev/null); "
               "echo host=$(sed -n 's/^HOST=//p' $R/tun.conf 2>/dev/null); "
               "echo key=$([ -f $R/tun_key ] && echo yes || echo no); "
               "echo pub=$(%s /mnt/app/dropbearmulti dropbearkey -y -f $R/tun_key 2>/dev/null | grep ^ssh-ed25519 | cut -d' ' -f1,2); "
               "echo md5_tun.sh=$(md5sum $R/tun.sh 2>/dev/null | cut -d' ' -f1); "
               "echo md5_tun_start.sh=$(md5sum $R/tun_start.sh 2>/dev/null | cut -d' ' -f1); "
               "echo md5_tun.conf=$(md5sum $R/tun.conf 2>/dev/null | cut -d' ' -f1); "
               "echo md5_known_hosts=$(md5sum $R/tunhome/.ssh/known_hosts 2>/dev/null | cut -d' ' -f1); "
               "echo device=$(md5sum /mnt/app/device 2>/dev/null | cut -d' ' -f1); "
               "echo hookmd5=$(md5sum /mnt/app/do_before_app 2>/dev/null | cut -d' ' -f1); "
               "echo para_free_kb=$(df -k /mnt/para | awk 'NR==2{print $4}')") % (R, KEEPER, KEEPER, LIB)
        out = self.sh(cmd)
        st = dict(l.split("=", 1) for l in out.splitlines() if "=" in l)
        if "device" not in st:
            raise Stop("no root shell on the camera at %s:%d (is it on our firmware, is the fleet key right?)"
                       % (self.host, self.port))
        return st

    def put(self, path, content, mode):
        d = os.path.dirname(path)
        self.sh("mkdir -p %s && chmod 700 %s && cat > %s.new && chmod %s %s.new && mv %s.new %s"
                % (d, d, path, mode, path, path, path), data=content, write=True)

    def gen_key(self):
        self.sh("cd %s && [ -f tun_key ] || %s /mnt/app/dropbearmulti dropbearkey -t ed25519 -f tun_key >/dev/null 2>&1; "
                "chmod 600 tun_key" % (R, LIB), write=True)
        if self.dry:
            return None
        return self.state().get("pub") or None

    def ensure_keeper(self, exists):
        s = stamp()
        if exists:
            cmd = ("cd /mnt/para && grep -q tun_start.sh replay_keeper.sh || { cp -p replay_keeper.sh "
                   "replay_keeper.sh.bak-%s-prelink && cp -p replay_keeper.sh replay_keeper.sh.new && printf '%%s\\n' %s "
                   ">> replay_keeper.sh.new && sh -n replay_keeper.sh.new && mv replay_keeper.sh.new replay_keeper.sh && "
                   "chmod 755 replay_keeper.sh; }" % (s, " ".join(shlex.quote(l) for l in KEEPER_LINES)))
            self.sh(cmd, write=True)
        else:
            body = "#!/bin/sh\n# /mnt/para/replay_keeper.sh: run every 45 s by the Replay boot hook (provision.py %s)\n%s\n" % (
                s, "\n".join(KEEPER_LINES))
            self.sh("cd /mnt/para && [ ! -f replay_keeper.sh ] && cat > replay_keeper.sh.new && sh -n replay_keeper.sh.new "
                    "&& chmod 755 replay_keeper.sh.new && mv replay_keeper.sh.new replay_keeper.sh", data=body, write=True)

    def kick_link(self):
        self.sh("[ -x %s/tun_start.sh ] && %s/tun_start.sh; true" % (R, R), write=True)


# ---------------------------------------------------------------- vps1 (this host)

class Vps:
    AK = "/var/lib/camtun/.ssh/authorized_keys"
    ALIASES = "/root/.config/reolink-cli/aliases.toml"
    KITS = "/etc/replay/kits.json"
    KITPASS = "/etc/replay/kitpass"
    SETUP = "/root/setup_camtun_vps1.sh"
    HOSTKEY = "/etc/ssh/ssh_host_ed25519_key.pub"
    CLI = "/root/.local/bin/reolink-cli"
    GATEWAY = "127.0.0.1:9100"

    def __init__(self, root="/", dry=False, would=None, fleet_key=None):
        self.root, self.dry = root, dry
        self.would = would if would is not None else []
        self.fleet_key = fleet_key

    def p(self, path):
        return os.path.join(self.root, path.lstrip("/"))

    def read(self, path):
        try:
            with open(self.p(path), encoding="utf-8") as f:
                return f.read()
        except OSError:
            return None

    # reads
    def used_links(self):
        used = {}

        def add(n, why):
            used.setdefault(int(n), []).append(why)
        for line in (self.read(self.AK) or "").splitlines():
            m = re.search(r" cam(\d+)\s*$", line)
            if m:
                add(m.group(1), "camtun key")
        for m in re.finditer(r"^\[cameras\.cam(\d+)\]", self.read(self.ALIASES) or "", re.M):
            add(m.group(1), "reolink-cli alias")
        for k in self.kits():
            m = re.fullmatch(r"cam(\d+)", k)
            if m:
                add(m.group(1), "kits.json")
        try:
            for f in os.listdir(self.p(self.KITPASS)):
                m = re.fullmatch(r"cam(\d+)\.json", f)
                if m:
                    add(m.group(1), "kitpass")
        except OSError:
            pass
        return used

    def kits(self):
        t = self.read(self.KITS)
        return json.loads(t) if t else {}

    def kitpass(self, cam):
        t = self.read("%s/%s.json" % (self.KITPASS, cam))
        return json.loads(t) if t else None

    def kitpass_by_uid(self, uid):
        try:
            names = sorted(os.listdir(self.p(self.KITPASS)))
        except OSError:
            return None
        for f in names:
            m = re.fullmatch(r"(cam\d+)\.json", f)
            if m:
                d = self.kitpass(m.group(1)) or {}
                if d.get("uid") == uid:
                    return m.group(1), d
        return None

    def authorized_pub(self, cam):
        for line in (self.read(self.AK) or "").splitlines():
            if line.rstrip().endswith(" " + cam):
                m = re.search(r"(ssh-ed25519 [A-Za-z0-9+/=]+)", line)
                return m.group(1) if m else ""
        return None

    def alias_host(self, cam):
        sect = None
        for line in (self.read(self.ALIASES) or "").splitlines():
            m = re.match(r"^\[cameras\.([^\]]+)\]", line)
            if m:
                sect = m.group(1)
                continue
            m = re.match(r'^host\s*=\s*"([^"]*)"', line)
            if m and sect == cam:
                return m.group(1)
        return None

    def host_key(self):
        t = self.read(self.HOSTKEY)
        if not t:
            raise Stop("cannot read vps1's host key %s" % self.HOSTKEY)
        return " ".join(t.split()[:2])

    def listening(self, port):
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=2):
                return True
        except OSError:
            return False

    def link_target(self, n):
        return fw.Target.from_link(n)

    def recordings(self, n, password):
        """Read-only: reolink-cli vod search over the link, else the shell's recording folder."""
        env = dict(os.environ, REOLINK_PASSWORD=password)
        try:
            p = subprocess.run([self.CLI, "--gateway-addr", self.GATEWAY, "--host", "127.0.0.1:%d" % (base(n) + 9),
                                "--user", "admin", "vod", "search", "--since", "1d", "--limit", "5"],
                               capture_output=True, text=True, timeout=90, env=env, cwd="/tmp")
            if p.returncode == 0 and p.stdout.strip():
                return "reolink-cli vod search: %d bytes of results" % len(p.stdout)
        except Exception:  # noqa: BLE001
            pass
        if self.fleet_key:
            sh = CamShell("127.0.0.1", base(n) + 22, self.fleet_key)
            out = sh.sh("ls /mnt/sda/Mp4Record 2>/dev/null | tail -3")
            if out.strip():
                return "shell recfile: days " + " ".join(out.split())
        return None

    # writes
    def _write_file(self, path, text, mode=0o600, backup=False):
        if self.dry:
            self.would.append("vps1: write %s (mode %o%s)" % (path, mode, ", backup first" if backup else ""))
            return
        full = self.p(path)
        os.makedirs(os.path.dirname(full), mode=0o700, exist_ok=True)
        if backup and os.path.exists(full):
            with open(full, "rb") as a, open(full + ".bak-" + stamp(), "wb") as b:
                b.write(a.read())
        tmp = full + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.chmod(tmp, mode)
        os.replace(tmp, full)

    def run(self, args, data=None, shown=None):
        if self.dry:
            self.would.append("vps1$ " + (shown or " ".join(shlex.quote(a) for a in args)))
            return ""
        p = subprocess.run(args, input=data, capture_output=True, text=True, timeout=120, cwd="/tmp")
        if p.returncode != 0:
            raise Stop("vps1 command failed (rc %d): %s: %s" % (p.returncode, shown or args[0], p.stderr.strip()[:300]))
        return p.stdout

    def write_kitpass(self, cam, obj):
        self._write_file("%s/%s.json" % (self.KITPASS, cam), json.dumps(obj, indent=1) + "\n", 0o600)

    def setup_camtun(self, cam, pub):
        self.run([self.SETUP, cam, pub], shown="%s %s %s" % (self.SETUP, cam, shlex.quote(pub or "<camera pubkey>")))

    def add_alias(self, cam, n, password):
        self.run([self.CLI, "device", "add", cam, "--host", "127.0.0.1:%d" % (base(n) + 9), "--user", "admin",
                  "--password-stdin", "--description", "Replay link %d" % n], data=password + "\n",
                 shown="%s device add %s --host 127.0.0.1:%d --user admin --password-stdin --description "
                       "'Replay link %d'   <<< (password on stdin)" % (self.CLI, cam, base(n) + 9, n))

    def put_kits_entry(self, cam, entry):
        k = self.kits()
        k[cam] = entry
        self._write_file(self.KITS, json.dumps(k, indent=1), 0o644, backup=True)
        if self.dry:
            self.would[-1] += ": %s = %s" % (cam, json.dumps(entry))


# ---------------------------------------------------------------- the provisioning run

class Provision:
    def __init__(self, target, shell, vps, password, manifest, dry=False, link_number=None, out=print,
                 link_wait_s=180, poll=3, do_wifi=True, uid_ok_elsewhere=False, wifi_wait_s=300, claim_token=None):
        self.t, self.shell, self.vps, self.pw, self.man = target, shell, vps, password, manifest
        self.dry, self.want_n, self.out = dry, link_number, out
        self.link_wait_s, self.poll, self.do_wifi = link_wait_s, poll, do_wifi
        self.uid_ok_elsewhere = uid_ok_elsewhere
        self.wifi_wait_s = wifi_wait_s
        self.claim_token = claim_token
        self.n = self.cam = self.uid = self.st = None
        self.secrets = None
        self.protected = None
        self.bootstrap = password
        self.wifi_status = None
        self.report = []

    # -- helpers
    def say(self, step, status, msg=""):
        self.report.append((step, status, msg))
        self.out("== %-13s %-8s %s" % (step, status, msg))

    def would_flush(self):
        for w in self.shell.would + self.vps.would:
            self.out("   WOULD: " + w)
        del self.shell.would[:]
        del self.vps.would[:]

    def http(self, target=None):
        return fw.Camera(target or self.t, self.pw)

    def http_call(self, cmd, param=None, target=None, action=0):
        cam = self.http(target)
        cam.login()
        try:
            return cam.call(cmd, param or {}, action=action)
        finally:
            cam.logout()

    def refuse(self, step, msg):
        """A policy refusal: apply stops here; a dry run reports it and keeps reading so every step is shown."""
        if not self.dry:
            raise Stop(msg)
        self.say(step, "REFUSE", "apply would stop here: " + msg)

    def writable(self, step):
        if self.protected:
            self.refuse(step, self.protected)
        elif self.n in PROTECTED_LINKS:
            self.refuse(step, "link %d is production camera cam%d: this tool never writes to it" % (self.n, self.n))

    # -- steps
    def login_ok(self, pw):
        cam = fw.Camera(self.t, pw)
        try:
            cam.login()
        except fw.CamError:
            return False
        cam.logout()
        return True

    def pick_password(self):
        """The camera's own password once provisioning set it (kitpass of its CAMN), else the bench password.
        At most two login attempts per run."""
        camn = self.st.get("camn")
        kp = self.vps.kitpass("cam%s" % camn) if camn else None
        if kp and kp.get("password") and kp.get("password") != self.bootstrap and self.login_ok(kp["password"]):
            return kp["password"], "the camera's own (kitpass cam%s)" % camn
        if self.login_ok(self.bootstrap):
            return self.bootstrap, "the bench password"
        raise Stop("neither the camera's kitpass password nor the bench password logs in")

    def preflight(self):
        self.st = self.shell.state()
        self.pw, which = self.pick_password()
        try:
            det = fw.detect(self.t, self.pw, self.man)      # refuses cam1 outside its gaps and cam2 by identity
        except fw.Refused as e:
            raise Stop(str(e))
        hv = det["hardVer"]
        self.uid = det.get("uid")
        if not self.uid or not re.fullmatch(r"[0-9A-Z]{16}", self.uid):
            raise Stop("could not read the camera's UID (GetP2p): %r" % self.uid)
        try:
            fw.check_identity(self.man, det, "write")       # protected by IDENTITY, whatever port or CAMN it has
        except fw.Refused as e:
            self.protected = str(e)
            self.refuse("preflight", str(e))
        board = self.man["boards"].get(hv) or {}
        if board.get("family") != "NT17":
            raise Stop("board %s: bench provisioning supports NT17 (%s) only; NT15 is cam1's line"
                       % (hv, "IPC_NT17NA616MPW"))
        if int(self.st.get("hook") or 0) < 1:
            raise Stop("the boot hook does not run replay_keeper.sh: flash our firmware first")
        want = board["build"]["expected_files_md5"]["/mnt/app/device"]
        if self.st.get("device") != want:
            raise Stop("/mnt/app/device md5 %s is not our build %s (%s)" % (
                self.st.get("device"), want, board.get("known_devices_md5", {}).get(self.st.get("device"), "unknown")))
        self.say("preflight", "ok", "%s %s, device %s…, UID %s, /mnt/para free %s KB, logged in with %s" % (
            hv, det["firmVer"], self.st["device"][:8], self.uid, self.st.get("para_free_kb"), which))

    def link_number(self):
        used = self.vps.used_links()
        mine = self.vps.kitpass_by_uid(self.uid)
        camn = self.st.get("camn")
        if camn:
            n, why = int(camn), "the camera's own tun.conf"
            if mine and mine[0] != "cam%d" % n:
                raise Stop("camera says link %d but vps1 reserved %s for UID %s" % (n, mine[0], self.uid))
        elif mine:
            n, why = int(mine[0][3:]), "reserved for this UID in kitpass"
        elif self.want_n:
            n, why = self.want_n, "--link-number"
            if n in used:
                raise Stop("link %d is already taken on vps1 (%s)" % (n, ", ".join(used[n])))
        else:
            n = FIRST_FREE
            while n in used or n in PROTECTED_LINKS:
                n += 1
            why = "next free (taken: %s)" % (", ".join("%d" % k for k in sorted(used)) or "none")
        if not 1 <= n <= 99:
            raise Stop("link number %d out of range" % n)
        self.n, self.cam = n, "cam%d" % n
        prot = " (PROTECTED: writes refused)" if n in PROTECTED_LINKS else ""
        self.say("link-number", "ok", "link %d from %s; vps1 ports ssh %d http %d baichuan %d rtsp %d%s" % (
            n, why, base(n) + 22, base(n) + 80, base(n) + 9, base(n) + 54, prot))
        others = [c for c, e in self.vps.kits().items() if e.get("uid") == self.uid and c != self.cam]
        if others and not self.uid_ok_elsewhere:
            self.refuse("link-number", "UID %s is already in kits.json as %s (via %s). Remove or migrate that entry "
                        "first (or pass --uid-ok-elsewhere)." % (
                            self.uid, ", ".join(others), ", ".join(self.vps.kits()[c].get("via", "?") for c in others)))

    def reserve(self):
        kp = self.vps.kitpass(self.cam)
        if kp and kp.get("uid") not in (None, self.uid):
            raise Stop("kitpass %s.json belongs to UID %s" % (self.cam, kp.get("uid")))
        need = (not kp or not all(k in kp for k in ("uid", "wifi", "password"))
                or kp.get("password") == self.bootstrap
                or (self.claim_token and (kp.get("claimToken"), kp.get("claimTokenSource")) != (self.claim_token, "app")))
        code = self.uid[-6:]
        if not need:
            self.secrets = kp
            self.say("reserve", "done", "/etc/replay/kitpass/%s.json holds uid, password, Wi-Fi%s" % (
                self.cam, " and the app's claim token" if kp.get("claimTokenSource") == "app" else ""))
            return
        self.writable("reserve")
        obj = dict(kp or {})
        obj.update(uid=self.uid, link=self.n)
        if not obj.get("password") or obj["password"] == self.bootstrap:
            obj["password"] = "".join(secrets.choice(ADMIN_ALPHABET) for _ in range(20))
        obj.setdefault("wifi", {"ssid": "Replay-%s" % code,
                                "password": "".join(secrets.choice(WIFI_ALPHABET) for _ in range(12))})
        if self.claim_token:
            obj.update(claimToken=self.claim_token, claimTokenSource="app")
        elif obj.get("claimTokenSource") != "app":
            obj.pop("claimToken", None)          # a token provision minted earlier is not the app's: drop it
        obj.setdefault("createdAt", datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds"))
        self.vps.write_kitpass(self.cam, obj)
        self.secrets = obj if not self.dry else {"uid": self.uid, "wifi": {"ssid": "Replay-%s" % code,
                                                                          "password": "<generated at apply>"},
                                                 "password": "<generated at apply>"}
        if self.dry and self.claim_token:
            self.secrets.update(claimToken="<the app's kit token>", claimTokenSource="app")
        self.say("reserve", "WOULD" if self.dry else "done", "kitpass %s.json (mode 600)" % self.cam)
        self.would_flush()

    def camera_files(self):
        files = link_files(self.n, self.vps.host_key())
        diff = [p for p, (txt, _m) in files.items() if self.st.get("md5_" + os.path.basename(p)) != md5s(txt)]
        if not diff:
            self.say("camera-files", "done", "tun.sh, tun_start.sh, tun.conf (CAMN=%d), known_hosts match" % self.n)
            return
        self.writable("camera-files")
        for p in diff:
            self.shell.put(p, files[p][0], files[p][1])
        self.say("camera-files", "WOULD" if self.dry else "done", "write " + ", ".join(os.path.basename(p) for p in diff))
        self.would_flush()

    def camera_key(self):
        if self.st.get("key") == "yes" and self.st.get("pub"):
            self.pub = self.st["pub"]
            self.say("camera-key", "done", "camera key exists: %s…" % self.pub[:40])
            return
        self.writable("camera-key")
        self.pub = self.shell.gen_key()
        if not self.dry and not self.pub:
            raise Stop("could not read the camera's new public key")
        self.say("camera-key", "WOULD" if self.dry else "done", "generated on the camera" + (
            ": %s…" % self.pub[:40] if self.pub else ""))
        self.would_flush()

    def camera_keeper(self):
        if int(self.st.get("keeperline") or 0) >= 1:
            self.say("camera-keeper", "done", "replay_keeper.sh already starts the link")
            return
        self.writable("camera-keeper")
        self.shell.ensure_keeper(self.st.get("keeper") == "yes")
        self.say("camera-keeper", "WOULD" if self.dry else "done",
                 "append link lines" if self.st.get("keeper") == "yes" else "create replay_keeper.sh")
        self.would_flush()

    def vps_camtun(self):
        have = self.vps.authorized_pub(self.cam)
        if have and self.pub and have == self.pub:
            self.say("vps-camtun", "done", "camtun authorises this camera's key for %s" % self.cam)
            return
        if have and not self.pub:
            self.say("vps-camtun", "note", "a key is authorised for %s; the camera key is not generated yet" % self.cam)
        self.writable("vps-camtun")
        self.vps.setup_camtun(self.cam, self.pub)
        self.say("vps-camtun", "WOULD" if self.dry else "done", "setup_camtun_vps1.sh %s" % self.cam)
        self.would_flush()

    def autoupgrade(self):
        en = self.http_call("GetAutoUpgrade").get("AutoUpgrade", {}).get("enable")
        if en == 0:
            self.say("autoupgrade", "done", "Reolink auto-update is off")
            return
        self.writable("autoupgrade")
        if self.dry:
            self.shell.would.append("camera HTTP: SetAutoUpgrade {\"AutoUpgrade\":{\"enable\":0}} then read back")
        else:
            self.http_call("SetAutoUpgrade", {"AutoUpgrade": {"enable": 0}})
            if self.http_call("GetAutoUpgrade").get("AutoUpgrade", {}).get("enable") != 0:
                raise Stop("auto-update still on after SetAutoUpgrade")
        self.say("autoupgrade", "WOULD" if self.dry else "done", "auto-update was %r -> 0" % en)
        self.would_flush()

    def link_up(self):
        ports = (base(self.n) + 9, base(self.n) + 80)
        if all(self.vps.listening(p) for p in ports):
            self.say("link-up", "done", "vps1 127.0.0.1:%d and :%d are listening" % ports)
            return
        if self.dry:
            self.shell.would.append("camera$ %s/tun_start.sh   (start the link now instead of waiting 45 s)" % R)
            self.vps.would.append("vps1: wait up to %d s for 127.0.0.1:%d and :%d" % ((self.link_wait_s,) + ports))
            self.say("link-up", "WOULD", "link %d is not up yet" % self.n)
            self.would_flush()
            return
        self.writable("link-up")
        self.shell.kick_link()
        t0 = time.time()
        while not all(self.vps.listening(p) for p in ports):
            if time.time() - t0 > self.link_wait_s:
                raise Stop("link %d did not come up in %d s: read /tmp/replay/tun.log on the camera"
                           % (self.n, self.link_wait_s))
            time.sleep(self.poll)
        self.say("link-up", "done", "after %.0f s" % (time.time() - t0))

    def vps_alias(self):
        want = "127.0.0.1:%d" % (base(self.n) + 9)
        have = self.vps.alias_host(self.cam)
        if have == want:
            self.say("vps-alias", "done", "reolink-cli %s -> %s" % (self.cam, want))
            return
        if have:
            self.refuse("vps-alias", "reolink-cli alias %s already points at %s, not %s: not overwriting"
                        % (self.cam, have, want))
            return
        self.writable("vps-alias")
        self.vps.add_alias(self.cam, self.n, self.pw)
        self.say("vps-alias", "WOULD" if self.dry else "done", "%s -> %s" % (self.cam, want))
        self.would_flush()

    def vps_kits(self):
        want = {"uid": self.uid, "user": "admin", "via": "link", "link": self.n,
                "passFile": "/etc/replay/kitpass/%s.json" % self.cam}
        have = self.vps.kits().get(self.cam)
        if have == want:
            self.say("vps-kits", "done", "kits.json %s is the link entry" % self.cam)
            return
        if have and have.get("uid") not in (None, self.uid):
            raise Stop("kits.json %s belongs to UID %s" % (self.cam, have.get("uid")))
        self.writable("vps-kits")
        self.vps.put_kits_entry(self.cam, want)
        self.say("vps-kits", "WOULD" if self.dry else "done", json.dumps(want))
        self.would_flush()

    def verify(self):
        lt = self.vps.link_target(self.n)
        if not self.vps.listening(base(self.n) + 80):
            if self.dry:
                self.say("verify", "WOULD", "UID, snapshot and recordings over link %d once it is up" % self.n)
                return
            raise Stop("link %d is down" % self.n)
        try:
            uid = self.http_call("GetP2p", target=lt).get("P2p", {}).get("uid")
        except fw.CamError as e:
            raise Stop("over link %d the camera refuses this camera's own password (%s): wrong camera on this link?"
                       % (self.n, e))
        if uid != self.uid:
            raise Stop("over link %d the camera says UID %r, the bench camera is %r: wrong camera on this link"
                       % (self.n, uid, self.uid))
        jpg = snapshot(lt, self.pw)
        if not jpg.startswith(b"\xff\xd8"):
            raise Stop("snapshot over link %d is not a JPEG (%d bytes)" % (self.n, len(jpg)))
        rec = self.vps.recordings(self.n, self.pw)
        if not rec:
            raise Stop("no recordings listed over link %d (reolink-cli vod search and shell both empty)" % self.n)
        self.say("verify", "ok", "UID %s over the link, snapshot %d B JPEG, %s" % (uid, len(jpg), rec))

    def admin_password(self):
        want = (self.secrets or {}).get("password")
        if want and self.pw == want:
            self.say("admin-password", "done", "the camera uses its own password (kitpass)")
            return
        self.writable("admin-password")
        if self.dry:
            self.shell.would.append('camera HTTP: ModifyUser {"User": {"userName": "admin", "password": <per-camera, '
                                    'from kitpass>}}, then log in with it (untested on Duo 3)')
            self.say("admin-password", "WOULD", "replace the bench password with the camera's own")
            self.would_flush()
            return
        try:
            self.http_call("ModifyUser", {"User": {"userName": "admin", "password": want}})
        except fw.CamError as e:
            raise Stop("the camera refused ModifyUser: %s" % e)
        if not self.login_ok(want):
            raise Stop("after ModifyUser the camera's own password does not log in: its admin password is now "
                       "UNKNOWN (bench or kitpass); check by hand before continuing")
        self.pw = want
        self.say("admin-password", "done", "set; only kitpass %s.json knows it" % self.cam)

    def wifi(self):
        if not self.do_wifi:
            self.say("wifi", "skipped", "--no-wifi")
            return
        want = self.secrets["wifi"]
        cur = self.http_call("GetWifi").get("Wifi", {})
        if cur.get("ssid") == want["ssid"] and cur.get("password") == want["password"]:
            self.wifi_status = "set earlier (read back from the camera)"
            self.say("wifi", "done", "camera Wi-Fi is %s" % want["ssid"])
            return
        self.writable("wifi")
        new = dict(cur)
        new.update(ssid=want["ssid"], password=want["password"])
        if self.dry:
            self.shell.would.append("camera HTTP: SetWifi {\"Wifi\": <current object with ssid=%s, password=<per-camera>>}"
                                    " (LAST step: the camera leaves the bench Wi-Fi; untested on Duo 3)" % want["ssid"])
            self.shell.would.append("vps1: wait up to %d s to see link %d drop and come back with the same UID and "
                                    "GetWifi ssid %s" % (self.wifi_wait_s, self.n, want["ssid"]))
            self.say("wifi", "WOULD", "%r -> %s" % (cur.get("ssid"), want["ssid"]))
            self.would_flush()
            return
        try:
            self.http_call("SetWifi", {"Wifi": new})
            self.say("wifi", "sent", "%r -> %s" % (cur.get("ssid"), want["ssid"]))
        except fw.CamError as e:
            raise Stop("the camera refused SetWifi: %s" % e)
        except (OSError, http.client.HTTPException) as e:
            # only a dropped connection is the expected "camera is switching networks"
            self.say("wifi", "sent", "connection dropped while switching (%s)" % e.__class__.__name__)
        self.wifi_status = self.watch_new_wifi(want["ssid"])
        self.say("wifi", "done" if self.wifi_status.startswith("verified") else "unverified", self.wifi_status)

    def watch_new_wifi(self, ssid):
        """Verified only when link N drops, comes back, and the camera behind it has our UID and the new SSID."""
        ports = (base(self.n) + 9, base(self.n) + 80)
        lt = self.vps.link_target(self.n)
        t0, saw_down = time.time(), False
        while time.time() - t0 < self.wifi_wait_s:
            up = all(self.vps.listening(p) for p in ports)
            if not up:
                saw_down = True
            elif saw_down:
                try:
                    uid = self.http_call("GetP2p", target=lt).get("P2p", {}).get("uid")
                    got = self.http_call("GetWifi", target=lt).get("Wifi", {}).get("ssid")
                except (fw.CamError, OSError, http.client.HTTPException):
                    uid = got = None
                if uid == self.uid and got == ssid:
                    return "verified: link %d came back from %s" % (self.n, ssid)
            time.sleep(self.poll)
        if not saw_down:
            try:
                got = self.http_call("GetWifi", target=lt).get("Wifi", {}).get("ssid")
            except (fw.CamError, OSError, http.client.HTTPException):
                got = None
            if got == ssid:
                return ("set, not yet verified: the camera reports %s but never left its current connection "
                        "(wired bench?)" % ssid)
        return "set, not yet verified: link %d was not seen back on %s within %d s" % (self.n, ssid, self.wifi_wait_s)

    def sticker(self):
        s = json.loads(json.dumps(self.secrets or {}))
        tok = s.get("claimToken") if s.get("claimTokenSource") == "app" else None
        if self.dry:  # a dry run never prints secrets, even ones already reserved
            s.setdefault("wifi", {})["password"] = "<per-camera, from kitpass>"
            tok = "<the app's kit token>" if (tok or self.claim_token) else None
        wifi_state = self.wifi_status or ("not changed (--no-wifi)" if not self.do_wifi else "not set")
        verified = wifi_state.startswith("verified") or wifi_state.startswith("set earlier")
        if not tok:
            self.say("sticker", "NO TOKEN", "create the kit in the app first and pass its token (REPLAY_CLAIM_TOKEN or "
                     "--claim-token-stdin); provision never mints one")
            self.out("   Admin call (signed in as an admin, from the app or with the admin's session):")
            self.out('     POST /api/kits/manage {"name": "Replay-%s", "cameraId": "camera%s", "uid": "%s", "linkN": %s}'
                     % (self.uid[-6:], self.n, self.uid, self.n))
            self.out("     -> 201 {kit: {id, token, ...}}: kit.token (24 hex) is the sticker token; then rerun provision")
            return None
        status = "preview" if self.dry else ("ok" if verified else "UNVERIFIED")
        self.say("sticker", status, "" if verified or self.dry else "Wi-Fi " + wifi_state)
        line = {"uid": self.uid, "linkN": self.n, "wifiSsid": s.get("wifi", {}).get("ssid"), "wifiVerified": verified}
        self.out("   UID:        %s" % self.uid)
        self.out("   Wi-Fi:      %s   [%s]" % (s.get("wifi", {}).get("ssid"), wifi_state))
        self.out("   Wi-Fi pass: %s" % s.get("wifi", {}).get("password"))
        self.out("   Claim QR:   https://replayjo.com/kit?k=%s" % tok)
        self.out("   Record:     %s" % json.dumps(line))
        return line

    STEPS = ("preflight", "link_number", "reserve", "camera_files", "camera_key", "camera_keeper", "admin_password",
             "vps_camtun", "autoupgrade", "link_up", "vps_alias", "vps_kits", "verify", "wifi", "sticker")

    def run(self):
        self.pub = None
        for name in self.STEPS:
            try:
                getattr(self, name)()
            except (Stop, fw.Refused, fw.CamError) as e:
                self.say(name.replace("_", "-"), "STOP", str(e))
                return False
        return True


def snapshot(target, password):
    cam = fw.Camera(target, password)
    cam.login()
    try:
        url = "%s/cgi-bin/api.cgi?cmd=Snap&channel=0&rs=%s&token=%s" % (target.http_base, secrets.token_hex(4), cam.token)
        with urllib.request.urlopen(url, timeout=20) as r:
            return r.read()
    finally:
        cam.logout()


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--cam-host", default="127.0.0.1", help="where the camera's ports are reachable from here")
    ap.add_argument("--ssh-port", type=int, help="camera SSH port (bench: the -R forward, e.g. 19022)")
    ap.add_argument("--http-port", type=int, help="camera HTTP port (bench: the -R forward, e.g. 19080)")
    ap.add_argument("--link", type=int, help="a camera already on Replay link N (ports +22/+80)")
    ap.add_argument("--fleet-key", required=True, help="SSH identity our firmware accepts (stays on vps1)")
    ap.add_argument("--link-number", type=int, help="use this link number (refused when taken)")
    ap.add_argument("--env-file", default="/opt/replay/env", help="CAM_PASS source when CAM_PASS is not set")
    ap.add_argument("--manifest", default=fw.DEFAULT_MANIFEST)
    ap.add_argument("--root", default="/", help="vps1 filesystem root (tests)")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--no-wifi", action="store_true")
    ap.add_argument("--uid-ok-elsewhere", action="store_true")
    ap.add_argument("--claim-token-stdin", action="store_true",
                    help="read the app's kit token (POST /api/kits/manage -> kit.token) from stdin; or env REPLAY_CLAIM_TOKEN")
    ap.add_argument("--bench-pass-file", help="JSON {password} left by unbox.py (/run/replay-unbox/<UID>.json)")
    a = ap.parse_args(argv)
    if a.link:
        if a.link == 2:
            print("cam2 is never touched")
            return 2
        if a.link == 1:
            try:
                fw.check_protected(fw.load_manifest(a.manifest), fw.Target.from_link(1), "read")
            except fw.Refused as e:
                print(str(e))
                return 2
        target = fw.Target.from_link(a.link)
        ssh_host, ssh_port = "127.0.0.1", base(a.link) + 22
    else:
        if not (a.ssh_port and a.http_port):
            ap.error("give --link N, or --ssh-port and --http-port")
        target = fw.Target("http://%s:%d" % (a.cam_host, a.http_port), a.cam_host, a.ssh_port, "host")
        ssh_host, ssh_port = a.cam_host, a.ssh_port
    # The bench password opens a fresh unit once: the admin-password step replaces it with the camera's own
    # (kitpass, mode 600); it is never stored. BENCH_CAM_PASS, else the legacy CAM_PASS.
    pw = None
    if a.bench_pass_file:
        with open(a.bench_pass_file, encoding="utf-8") as f:
            pw = json.load(f).get("password")
    pw = pw or os.environ.get("BENCH_CAM_PASS") or os.environ.get("CAM_PASS")
    tok = sys.stdin.readline().strip() if a.claim_token_stdin else os.environ.get("REPLAY_CLAIM_TOKEN", "").strip()
    if tok and not re.fullmatch(r"[0-9a-f]{24}", tok):
        print("the claim token must be the app's kit token: 24 hex characters")
        return 2
    if not pw:
        for line in open(a.env_file, encoding="utf-8"):
            if line.startswith("CAM_PASS="):
                pw = line.split("=", 1)[1].strip().strip('"').strip("'")
    if not pw:
        print("no bench password (BENCH_CAM_PASS or CAM_PASS)")
        return 2
    shell = CamShell(ssh_host, ssh_port, a.fleet_key, dry=a.dry_run)
    vps = Vps(root=a.root, dry=a.dry_run, fleet_key=a.fleet_key)
    print("provision %s (%s) %s" % (target.http_base, "DRY RUN: nothing is written" if a.dry_run else "APPLY",
                                    time.strftime("%Y-%m-%d %H:%M:%SZ", time.gmtime())))
    ok = Provision(target, shell, vps, pw, fw.load_manifest(a.manifest), dry=a.dry_run, link_number=a.link_number,
                   do_wifi=not a.no_wifi, uid_ok_elsewhere=a.uid_ok_elsewhere, claim_token=tok or None).run()
    return 0 if ok else 3


if __name__ == "__main__":
    sys.exit(main())
