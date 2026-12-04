#!/usr/bin/env python3
"""fwjob.py: one firmware update over a Replay link, as its own process.

api.py starts it with systemd-run (unit replay-fw-<cam>), so a restart of replay-control never kills a flash
half-way. It holds the per-camera and the host-wide flash locks for its whole life and writes its progress to a
state file that api.py reads. Passwords never go on the command line: the camera's own password comes from
/etc/replay/kitpass/<cam>.json, else CAM_PASS from the environment or the env file (cameras from before
per-camera passwords).

    fwjob.py --cam cam11 --board IPC_NT17NA616MPW --pak /root/cam3-own/... --state /run/replay-fw/cam11.json
"""
import argparse
import fcntl
import json
import os
import re
import sys
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import replayfw as fw  # noqa: E402

TERMINAL = ("done", "failed", "aborted", "refused", "lost")


def camera_password(cam, kitpass_dir="/etc/replay/kitpass", env_file="/opt/replay/env"):
    """The camera's own password (kitpass), else the legacy shared CAM_PASS."""
    try:
        with open(os.path.join(kitpass_dir, "%s.json" % cam), encoding="utf-8") as f:
            pw = json.load(f).get("password")
            if pw:
                return pw
    except (OSError, ValueError):
        pass
    pw = os.environ.get("CAM_PASS")
    if not pw and env_file:
        try:
            with open(env_file, encoding="utf-8") as f:
                for line in f:
                    if line.startswith("CAM_PASS="):
                        pw = line.split("=", 1)[1].strip().strip('"').strip("'")
        except OSError:
            pass
    return pw


def write_state(path, job):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(job, f, indent=1, default=str)
    os.replace(tmp, path)


def read_state(path):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def take_lock(path):
    f = open(path, "w")
    try:
        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        f.close()
        return None
    return f


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--cam", required=True)
    ap.add_argument("--board", required=True)
    ap.add_argument("--pak", required=True)
    ap.add_argument("--state", required=True)
    ap.add_argument("--key")
    ap.add_argument("--throughput", type=float)
    ap.add_argument("--manifest", default=fw.DEFAULT_MANIFEST)
    ap.add_argument("--lock-dir", default="/run/lock")
    ap.add_argument("--kitpass-dir", default="/etc/replay/kitpass")
    ap.add_argument("--env-file", default="/opt/replay/env")
    ap.add_argument("--test-http", help=argparse.SUPPRESS)      # tests: fake camera instead of the link
    ap.add_argument("--test-ssh-port", type=int, help=argparse.SUPPRESS)
    ap.add_argument("--test-flash-kwargs", help=argparse.SUPPRESS)
    a = ap.parse_args(argv)
    m = re.fullmatch(r"cam([0-9]{1,2})", a.cam)
    if not m:
        print("bad camera name", file=sys.stderr)
        return 2
    job = {"camera": a.cam, "state": "running", "board": a.board, "pid": os.getpid(), "startedAt": time.time(),
           "log": []}

    def log(msg):
        job["log"].append("%s %s" % (time.strftime("%H:%M:%SZ", time.gmtime()), msg))
        write_state(a.state, job)

    glock = take_lock(os.path.join(a.lock_dir, "replayfw-global.lock"))
    clock = take_lock(os.path.join(a.lock_dir, "replayfw-%s.lock" % a.cam)) if glock else None
    if not glock or not clock:
        job.update(state="refused", error="another firmware update holds the lock", finishedAt=time.time())
        write_state(a.state, job)
        return 2
    write_state(a.state, job)
    code = 3
    try:
        pw = camera_password(a.cam, a.kitpass_dir, a.env_file)
        if not pw:
            raise fw.Refused("no password for %s (kitpass or CAM_PASS)" % a.cam)
        if a.test_http:
            target = fw.Target.from_host(a.test_http, ssh_port=a.test_ssh_port or 22)
        else:
            target = fw.Target.from_link(int(m.group(1)))
        kw = json.loads(a.test_flash_kwargs) if a.test_flash_kwargs else {}
        if kw.pop("md5_none", False):
            kw["md5_probe"] = lambda: None
        r = fw.flash(target, pw, fw.load_manifest(a.manifest), a.pak, a.board, throughput_mbps=a.throughput,
                     key_path=a.key, log=log, **kw)
        job.update(state="done", result=r)
        code = 0
    except fw.Refused as e:
        job.update(state="refused", error=str(e))
        code = 2
    except fw.FlashFailed as e:
        job.update(state="aborted" if str(e).startswith("ABORT") else "failed", error=str(e),
                   result=getattr(e, "result", None))
        code = 4 if str(e).startswith("ABORT") else 3
    except Exception as e:  # noqa: BLE001
        job.update(state="failed", error="%s: %s" % (e.__class__.__name__, e), trace=traceback.format_exc()[-2000:])
    finally:
        job["finishedAt"] = time.time()
        write_state(a.state, job)
        clock.close()
        glock.close()
    return code


if __name__ == "__main__":
    sys.exit(main())
