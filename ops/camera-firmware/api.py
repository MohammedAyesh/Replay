"""FastAPI router for firmware checks and updates over the Replay link (to be mounted in vps1's control.py).

    from api import make_router              # ops/camera-firmware/api.py
    app.include_router(make_router(dependencies=[Depends(require_api_key)]))

GET  /firmware/{cam}/check            detect + plan over link N (cam = camN). Read-only.
POST /firmware/{cam}/update           {"confirm": true, "board": "<hardVer>", "throughputMbps": 8.0}
                                      starts a background flash; refused without confirm=true and the exact board.
GET  /firmware/{cam}/update           status of the last/current job for that camera.

Nothing here flashes unless the request carries confirm=true AND board equal to the camera's hardVer.
One flash at a time on this host (bandwidth, and one recovery at a time), one job per camera (flock).
The camera is refused while vps1 is pulling its SD card, holding it live, or in VAR mode.
"""
import fcntl
import json
import os
import re
import threading
import time
import traceback

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import replayfw as fw

CAM_RE = re.compile(r"^cam([0-9]{1,2})$")
_GLOBAL = threading.Lock()


class UpdateRequest(BaseModel):
    confirm: bool = False
    board: str = ""
    throughputMbps: float | None = None


def _busy_reasons(cam, lock_dir="/run/lock", reocam="/opt/reocam"):
    why = []
    lk = os.path.join(lock_dir, "sdpull-%s.pull.lock" % cam)
    if os.path.exists(lk):
        try:
            with open(lk, "r") as f:
                try:
                    fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    fcntl.flock(f, fcntl.LOCK_UN)
                except OSError:
                    why.append("an SD pull holds %s" % lk)
        except OSError:
            pass
    for d in ("live-hold", "var-only"):
        if os.path.exists(os.path.join(reocam, d, cam)):
            why.append("%s/%s/%s exists" % (reocam, d, cam))
    return why


def make_router(manifest_path=None, env_file="/opt/replay/env", keys_file="/etc/replay/fw-keys.json",
                pak_root=None, state_dir="/run/replay-fw", lock_dir="/run/lock", reocam="/opt/reocam",
                dependencies=None, flash_kwargs=None, target_factory=None):
    """keys_file: optional JSON {"cam3": "/root/.ssh/cam3_access"} for the read-only md5 proof after a flash.
    pak_root: where the paks are (default: the manifest's vps1_path). target_factory(n) for tests."""
    router = APIRouter(dependencies=dependencies or [])
    jobs = {}
    os.makedirs(state_dir, exist_ok=True)

    def manifest():
        return fw.load_manifest(manifest_path)

    def password():
        pw = os.environ.get("CAM_PASS")
        if not pw:
            with open(env_file, encoding="utf-8") as f:
                for line in f:
                    if line.startswith("CAM_PASS="):
                        pw = line.split("=", 1)[1].strip().strip('"').strip("'")
        if not pw:
            raise HTTPException(500, "CAM_PASS not configured")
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
        n = int(m.group(1))
        return (target_factory or fw.Target.from_link)(n)

    def pak_path(entry):
        return os.path.join(pak_root, entry["file"]) if pak_root else entry["vps1_path"]

    def save(cam, job):
        path = os.path.join(state_dir, "%s.json" % cam)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(job, f, indent=1, default=str)
        os.replace(tmp, path)

    @router.get("/firmware/{cam}/check")
    def check(cam: str, throughputMbps: float | None = None):
        t = target(cam)
        man = manifest()
        try:
            det = fw.detect(t, password(), man, key_path=key_for(cam))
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
        if cam in jobs:
            return jobs[cam]
        path = os.path.join(state_dir, "%s.json" % cam)
        if os.path.exists(path):
            with open(path, encoding="utf-8") as f:
                return json.load(f)
        return {"camera": cam, "state": "none"}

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
        busy = _busy_reasons(cam, lock_dir, reocam)
        if busy:
            raise HTTPException(409, "camera busy: " + "; ".join(busy))
        if req.board not in man["boards"] or not man["boards"][req.board].get("build"):
            raise HTTPException(409, "no Replay build for board %r" % req.board)
        pw = password()
        if not _GLOBAL.acquire(blocking=False):
            raise HTTPException(409, "another firmware update is running on this host")
        lockf = open(os.path.join(lock_dir, "replayfw-%s.lock" % cam), "w")
        try:
            fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            lockf.close()
            _GLOBAL.release()
            raise HTTPException(409, "an update for %s is already running" % cam)
        job = {"camera": cam, "state": "running", "board": req.board, "startedAt": time.time(), "log": []}
        jobs[cam] = job
        save(cam, job)

        def log(msg):
            job["log"].append("%s %s" % (time.strftime("%H:%M:%SZ", time.gmtime()), msg))
            save(cam, job)

        def run():
            try:
                r = fw.flash(t, pw, man, pak_path(man["boards"][req.board]["build"]), req.board,
                             throughput_mbps=req.throughputMbps, key_path=key_for(cam), log=log,
                             **(flash_kwargs or {}))
                job.update(state="done", result=r)
            except fw.Refused as e:
                job.update(state="refused", error=str(e))
            except fw.FlashFailed as e:
                job.update(state="aborted" if str(e).startswith("ABORT") else "failed", error=str(e),
                           result=getattr(e, "result", None))
            except Exception as e:  # noqa: BLE001
                job.update(state="failed", error="%s: %s" % (e.__class__.__name__, e),
                           trace=traceback.format_exc()[-2000:])
            finally:
                job["finishedAt"] = time.time()
                save(cam, job)
                fcntl.flock(lockf, fcntl.LOCK_UN)
                lockf.close()
                _GLOBAL.release()

        threading.Thread(target=run, name="replayfw-%s" % cam, daemon=True).start()
        return {"camera": cam, "state": "running", "status": "/firmware/%s/update" % cam}

    return router
