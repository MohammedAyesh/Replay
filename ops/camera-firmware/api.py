"""FastAPI router for firmware checks and updates over the Replay link (to be mounted in vps1's control.py).

    from api import make_router              # ops/camera-firmware/api.py
    app.include_router(make_router(dependencies=[Depends(require_api_key)]))

GET  /firmware/{cam}/check            detect + plan over link N (cam = camN). Read-only.
POST /firmware/{cam}/update           {"confirm": true, "board": "<hardVer>", "throughputMbps": 8.0}
                                      starts fwjob.py as its own systemd unit (replay-fw-<cam>); refused without
                                      confirm=true and the exact board.
GET  /firmware/{cam}/update           the job's state file; a "running" job whose unit is gone reads as "lost".

Refused while the camera is busy: an SD pull holds its lock, a live/VAR hold exists, an HQ job for it is not
finished (/opt/replay/jobs/hq/<cam>/*.json), or a booked window is within 30 min of now. One flash per host.
"""
import calendar
import fcntl
import glob
import json
import os
import re
import subprocess
import sys
import time

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import fwjob
import replayfw as fw

CAM_RE = re.compile(r"^cam([0-9]{1,2})$")
HERE = os.path.dirname(os.path.abspath(__file__))
INACTIVE_JOB = {"done", "partial", "failed", "cancelled", "stopped", "error", "test", "test-assembled", "test-deleted"}
BOOKING_MARGIN_S = 30 * 60


class UpdateRequest(BaseModel):
    confirm: bool = False
    board: str = ""
    throughputMbps: float | None = None


def _flock_free(path):
    """True when nobody holds an exclusive flock on path (checked without keeping it)."""
    if not os.path.exists(path):
        return True
    try:
        with open(path, "r") as f:
            try:
                fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                fcntl.flock(f, fcntl.LOCK_UN)
                return True
            except OSError:
                return False
    except OSError:
        return True


def _amman_epoch(s):
    """'2026-12-02 18:00:00' in Amman local time (UTC+3) -> epoch seconds. '... 24:00:00' is next-day midnight."""
    if s.endswith(" 24:00:00"):
        return calendar.timegm(time.strptime(s[:10], "%Y-%m-%d")) + 86400 - fw.AMMAN_OFFSET_S
    return calendar.timegm(time.strptime(s, "%Y-%m-%d %H:%M:%S")) - fw.AMMAN_OFFSET_S


def busy_reasons(cam, lock_dir="/run/lock", reocam="/opt/reocam", jobs_dir="/opt/replay/jobs/hq", now=None):
    now = time.time() if now is None else now
    why = []
    lk = os.path.join(lock_dir, "sdpull-%s.pull.lock" % cam)
    if not _flock_free(lk):
        why.append("an SD pull holds %s" % lk)
    # The holders write "<cam>.<suffix>": livehold.py <cam>.live, var_mode.py <cam>.<jobId>, gapstore <cam>.gapstore.
    # Matched like gapstore.hold_present (cam1 must not match cam10), but the gap store's own marker counts here:
    # its FTP push is still using the camera.
    for d in ("live-hold", "var-only"):
        for path in sorted(glob.glob(os.path.join(reocam, d, cam + "*"))):
            name = os.path.basename(path)
            if name.endswith(".bunnylive-was-active"):
                continue
            if name == cam or not name[len(cam)].isdigit():
                why.append("%s/%s/%s exists" % (reocam, d, name))
    for path in sorted(glob.glob(os.path.join(jobs_dir, cam, "*.json"))):
        try:
            with open(path, encoding="utf-8") as f:
                j = json.load(f)
        except (OSError, ValueError):
            why.append("unreadable HQ job %s" % path)
            continue
        st = (j.get("status") or "").lower()
        if st not in INACTIVE_JOB:
            why.append("HQ job %s is %s" % (os.path.basename(path), st or "without a status"))
        req = j.get("requested") or {}
        if st != "cancelled" and req.get("start") and req.get("end"):
            try:
                s, e = _amman_epoch(req["start"]), _amman_epoch(req["end"])
            except ValueError:
                continue
            if s - BOOKING_MARGIN_S <= now <= e + BOOKING_MARGIN_S:
                why.append("booked window %s - %s (Amman) is within 30 min" % (req["start"], req["end"]))
    return why


def _systemd_spawn(cam, argv):
    subprocess.run(["systemd-run", "--unit", "replay-fw-%s" % cam, "--collect", "--quiet",
                    "--property=KillMode=process", "--"] + argv, check=True, timeout=30)


def _systemd_active(cam):
    return subprocess.run(["systemctl", "is-active", "--quiet", "replay-fw-%s" % cam]).returncode == 0


def make_router(manifest_path=None, env_file="/opt/replay/env", keys_file="/etc/replay/fw-keys.json",
                kitpass_dir="/etc/replay/kitpass", pak_root=None, state_dir="/run/replay-fw", lock_dir="/run/lock",
                reocam="/opt/reocam", jobs_dir="/opt/replay/jobs/hq", dependencies=None, python=None,
                spawn=None, unit_active=None, target_factory=None, job_extra_args=None):
    """keys_file: JSON {"cam11": "/root/.ssh/replay_fleet"} for reading file md5s (required for cameras already on
    Replay firmware). spawn(cam, argv) / unit_active(cam) default to systemd-run / systemctl (tests replace them).
    target_factory(n) and job_extra_args are for tests."""
    router = APIRouter(dependencies=dependencies or [])
    os.makedirs(state_dir, exist_ok=True)
    spawn = spawn or _systemd_spawn
    unit_active = unit_active or _systemd_active
    python = python or sys.executable

    def manifest():
        return fw.load_manifest(manifest_path)

    def password(cam):
        pw = fwjob.camera_password(cam, kitpass_dir, env_file)
        if not pw:
            raise HTTPException(500, "no camera password configured")
        return pw

    def key_for(cam):
        try:
            with open(keys_file, encoding="utf-8") as f:
                return json.load(f).get(cam)
        except (OSError, ValueError):
            return None

    def target(cam):
        m = CAM_RE.match(cam)
        if not m:
            raise HTTPException(404, "unknown camera")
        return (target_factory or fw.Target.from_link)(int(m.group(1)))

    def state_path(cam):
        return os.path.join(state_dir, "%s.json" % cam)

    @router.get("/firmware/{cam}/check")
    def check(cam: str, throughputMbps: float | None = None):
        t = target(cam)
        man = manifest()
        try:
            det = fw.detect(t, password(cam), man, key_path=key_for(cam))
        except fw.Refused as e:
            raise HTTPException(409, str(e))
        except Exception as e:  # noqa: BLE001
            raise HTTPException(502, "camera unreachable over link: %s" % e.__class__.__name__)
        try:
            p = fw.plan(det, man, throughput_mbps=throughputMbps, target=t)
            return {"camera": cam, "detect": det, "plan": p, "canUpdate": True}
        except fw.Refused as e:
            return {"camera": cam, "detect": det, "refused": str(e), "canUpdate": False}

    @router.get("/firmware/{cam}/update")
    def status(cam: str):
        target(cam)
        job = fwjob.read_state(state_path(cam))
        if not job:
            return {"camera": cam, "state": "none"}
        if job.get("state") in ("starting", "running") and not unit_active(cam):
            job["state"] = "lost"
            job["error"] = ("the job's unit replay-fw-%s is gone but its state says it was still running: it was "
                            "killed or crashed. The camera's state is UNKNOWN; run replayfw.py verify." % cam)
        return job

    @router.post("/firmware/{cam}/update", status_code=202)
    def update(cam: str, req: UpdateRequest):
        t = target(cam)
        if req.confirm is not True or not req.board:
            raise HTTPException(400, "refused: set confirm=true and board=<the camera's hardVer> to flash")
        man = manifest()
        try:
            fw.check_protected(man, t, "flash")
        except fw.Refused as e:
            raise HTTPException(409, str(e))
        busy = busy_reasons(cam, lock_dir, reocam, jobs_dir)
        if busy:
            raise HTTPException(409, "camera busy: " + "; ".join(busy))
        b = man["boards"].get(req.board) or {}
        if not b.get("build"):
            raise HTTPException(409, "no Replay build for board %r" % req.board)
        if unit_active(cam):
            raise HTTPException(409, "an update for %s is already running" % cam)
        if not _flock_free(os.path.join(lock_dir, "replayfw-global.lock")):
            raise HTTPException(409, "another firmware update is running on this host")
        password(cam)  # fail now, not inside the unit
        pak = os.path.join(pak_root, b["build"]["file"]) if pak_root else b["build"]["vps1_path"]
        argv = [python, "-I", os.path.join(HERE, "fwjob.py"), "--cam", cam, "--board", req.board, "--pak", pak,
                "--state", state_path(cam), "--lock-dir", lock_dir, "--kitpass-dir", kitpass_dir,
                "--env-file", env_file or ""]
        if manifest_path:
            argv += ["--manifest", manifest_path]
        if key_for(cam):
            argv += ["--key", key_for(cam)]
        if req.throughputMbps:
            argv += ["--throughput", str(req.throughputMbps)]
        argv += list(job_extra_args or [])
        fwjob.write_state(state_path(cam), {"camera": cam, "state": "starting", "board": req.board,
                                            "startedAt": time.time(), "log": []})
        try:
            spawn(cam, argv)
        except Exception as e:  # noqa: BLE001
            fwjob.write_state(state_path(cam), {"camera": cam, "state": "failed", "board": req.board,
                                                "error": "could not start the job: %s" % e})
            raise HTTPException(500, "could not start the update job")
        return {"camera": cam, "state": "starting", "unit": "replay-fw-%s" % cam,
                "status": "/firmware/%s/update" % cam}

    return router
