#!/opt/replay/venv/bin/python3
"""Pull a match off the SD card WHILE it is being played, publish at the whistle.

  scheduled_pull.py <cam> "<start>" "<end>" "<title>" <jobId>
  times are Amman local "YYYY-MM-DD HH:MM:SS" (the camera clock)

Added 2026-09-21 for the field owner console: an owner books a match window in
advance. This process writes the ordinary job JSON (/opt/replay/jobs/hq/<cam>/
<jobId>.json), so the app polls it exactly like an on-demand pull:

  scheduled  before the window starts
  recording  during the window (and until the last segment closes): every
             closed segment that overlaps the window is downloaded into the
             shared prefetch cache (/opt/reocam/sdcache/<cam>/) as it appears
  -> exec sdpull_cli_job.py with the SAME jobId. That job finds every segment
     in the cache (hard-links, no download), assembles, uploads to Bunny, polls
     to status 4 -> done/partial/failed as usual.

Why not sdpull_prefetch.py: it compares the camera's Amman times against
datetime.now(), which on vps1 is Europe/Berlin (one hour behind Amman), and it
searches only up to the window end, so it can never see the segment that
proves the last one closed. Both are fixed here; prefetch is left untouched
for match_capture.py.

Closure rule. A segment is closed when a NEWER segment exists on the card. The
search therefore runs to end + LOOKAHEAD so the segment after the one covering
the final whistle becomes visible. Fallback: if nothing newer appears by
end + CLOSE_DEADLINE (camera stopped recording, card full), finalise anyway -
the job pulls whatever exists and reports partial honestly.

Cache files this job put there are deleted after the final job exits (the
cache otherwise grows forever - 7.4 GB of Aug 28 segments were found in it).

Survives a VPS reboot via scheduled_resume.py (cron), which relaunches any job
still 'scheduled'/'recording' whose pid is gone.
"""
import datetime, fcntl, json, os, subprocess, sys, time

CAM, START_S, END_S, TITLE, JOB = sys.argv[1:6]

CLI = "/root/.local/bin/reolink-cli"
GATEWAY = os.environ.get("REOLINK_GATEWAY", "127.0.0.1:9100")
STREAM = os.environ.get("REOLINK_STREAM", "main")
CACHE = os.environ.get("SDPULL_CACHE", "/opt/reocam/sdcache")
POLL = int(os.environ.get("SCHED_POLL_SECONDS", "90"))
LOOKAHEAD = int(os.environ.get("SCHED_LOOKAHEAD_SECONDS", "1200"))
CLOSE_DEADLINE = int(os.environ.get("SCHED_CLOSE_DEADLINE_SECONDS", "1200"))
MIN_FREE_MB = int(os.environ.get("SCHED_MIN_FREE_MB", "12000"))
WORKERS = int(os.environ.get("SCHED_WORKERS", "4"))
AMMAN_OFFSET = datetime.timedelta(hours=int(os.environ.get("CAMERA_UTC_OFFSET_HOURS", "3")))

JDIR = f"/opt/replay/jobs/hq/{CAM}"
os.makedirs(JDIR, exist_ok=True)
JPATH = f"{JDIR}/{JOB}.json"
CDIR = os.path.join(CACHE, CAM)
os.makedirs(CDIR, exist_ok=True)


def amman_now():
    # NEVER datetime.now(): vps1 runs Europe/Berlin.
    return datetime.datetime.utcnow() + AMMAN_OFFSET


def parse_dt(s):
    if s.endswith(" 24:00:00"):
        return datetime.datetime.strptime(s[:10], "%Y-%m-%d") + datetime.timedelta(days=1)
    return datetime.datetime.strptime(s, "%Y-%m-%d %H:%M:%S")


t0, t1 = parse_dt(START_S), parse_dt(END_S)

# One process per booking, ever: a relaunch by scheduled_resume.py while this
# one is alive exits here instead of doubling the downloads.
_JOBLOCK = open(f"/run/lock/sched-{JOB}.lock", "w")
try:
    fcntl.flock(_JOBLOCK, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(0)

# 2026-12-04: control.py's cancel writes <jobId>.cancelling before it kills this process, and the cancelled JSON
# once VAR and the Bunny video are cleaned up. A cancelled booking is never resumed or written over.
CANCEL_MARK = JPATH[:-len(".json")] + ".cancelling"


def _cancelled():
    if os.path.exists(CANCEL_MARK):
        return True
    try:
        with open(JPATH) as f:
            return json.load(f).get("status") in ("cancelled", "cancelling")
    except Exception:
        return False


if _cancelled():
    print("job is cancelled; not resuming it", flush=True)
    sys.exit(0)

state = {}
if os.path.exists(JPATH):
    try:
        state = json.load(open(JPATH))
    except Exception:
        state = {}
state.update({"jobId": JOB, "cam": CAM, "source": "cli", "engine": "scheduled",
              "title": TITLE, "requested": {"start": START_S, "end": END_S},
              "scheduled": True, "pid": os.getpid(),
              "videoId": state.get("videoId"), "error": None})
state.setdefault("startedAt", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
state.setdefault("cachedSegments", [])


import threading as _th
_FLUSH_LOCK = _th.Lock()


def flush(**kw):
    with _FLUSH_LOCK:
        _flush(**kw)


def _flush(**kw):
    state.update(kw)
    state["updatedAt"] = datetime.datetime.utcnow().isoformat() + "Z"
    if _cancelled():
        return      # 2026-12-04: never write a live status over a cancel
    tmp = JPATH + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f)
    os.replace(tmp, JPATH)


# 2026-12-04 (Replay Cameras v2): a kit camera on a Replay link downloads through linkpull.py (reolink-cli, then the
# camera's shell where the firmware refuses the CLI). None for cam1-cam3 and every other camera: unchanged.
try:
    import linkpull as _lp
    LINK = _lp.link_info(CAM)
except Exception:
    _lp, LINK = None, None


def cli(*args, timeout=1800):
    p = subprocess.run([CLI, "--camera", CAM, "--gateway-addr", GATEWAY, *args],
                       capture_output=True, timeout=timeout, env={**os.environ, "HOME": "/root"})
    out = p.stdout.decode("utf-8", "replace").strip()
    if not out:
        raise RuntimeError(f"no output (rc={p.returncode}) {p.stderr.decode('utf-8','replace')[:160]}")
    d = json.loads(out.splitlines()[-1])
    if not d.get("ok"):
        e = d.get("error") or {}
        raise RuntimeError(f"{e.get('code')}: {e.get('message')}")
    return d["data"]


def day_slices(a, b):
    # reolink-cli refuses cross-month searches; per-day slices are always safe.
    while a < b:
        nxt = (a + datetime.timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        yield a, min(nxt - datetime.timedelta(seconds=1), b)
        a = nxt


def search(a, b):
    items, seen = [], set()
    for s0, s1 in day_slices(a, b):
        d = cli("vod", "search", "--from", s0.strftime("%Y-%m-%dT%H:%M:%S"),
                "--to", s1.strftime("%Y-%m-%dT%H:%M:%S"),
                "--stream", STREAM, "--limit", "500", timeout=180)
        for it in d.get("items", []):
            if it.get("name") not in seen:
                seen.add(it.get("name"))
                items.append(it)
    items.sort(key=lambda x: x.get("startTime", ""))
    return items


def ts(s):
    try:
        return datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%S")
    except Exception:
        return None


def free_mb():
    st = os.statvfs(CACHE)
    return st.f_bavail * st.f_frsize // (1024 * 1024)


def cached_ok(it):
    p = os.path.join(CDIR, it["name"] + ".mp4")
    return os.path.exists(p) and (not it.get("fileSize") or
                                  os.path.getsize(p) >= int(it["fileSize"]) * 0.97)


# ------------------------------------------------------------ VAR (2026-09-22)
# The booking also opens a private VAR window: camera FTP push + live DVR from
# VAR_LEAD before kick-off to VAR_TAIL after the whistle. var_mode.py owns the
# mechanics (markers, FTP, keeping it off public surfaces).
VAR_ENABLED = os.environ.get("SCHED_VAR", "1") == "1" and CAM in ("cam1", "cam2")
VAR_LEAD = int(os.environ.get("SCHED_VAR_LEAD_SECONDS", "180"))
VAR_TAIL = int(os.environ.get("SCHED_VAR_TAIL_SECONDS", "300"))
var_on_at = t0 - datetime.timedelta(seconds=VAR_LEAD)
var_off_at = t1 + datetime.timedelta(seconds=VAR_TAIL)
state.setdefault("var", {"state": "pending" if VAR_ENABLED else "unsupported",
                         "cam": CAM})


def var(action):
    r = subprocess.run(["/opt/replay/var_mode.py", action, CAM, JOB],
                       capture_output=True, text=True, timeout=180)
    try:
        return json.loads((r.stdout or "{}").strip().splitlines()[-1])
    except Exception:
        return {"var": "error", "detail": (r.stderr or "")[-200:]}


def var_tick():
    if not VAR_ENABLED:
        return
    now = amman_now()
    st = state["var"].get("state")
    if st in ("pending", "ftp-failed") and var_on_at <= now < var_off_at:
        res = var("start")
        state["var"].update(state=res.get("var"), since=time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        flush()
    elif st == "on" and now >= var_off_at:
        res = var("stop")
        state["var"].update(state="done", result=res.get("var"))
        flush()


def _on_term(signum, frame):
    # cancelled booking: never leave a camera pushing
    if VAR_ENABLED and state["var"].get("state") == "on":
        var("stop")
        state["var"]["state"] = "done"
    flush(status=state.get("status"), message="stopped")
    sys.exit(0)


import signal, threading
signal.signal(signal.SIGTERM, _on_term)

# var_tick must not depend on the main loop: a single segment download on
# cam1 can take ~10 min, and the first live test (2026-09-22) left VAR open
# 4+ min past its close time because the tick only ran between downloads.
def _var_loop():
    while state["var"].get("state") not in ("done", "closing", "unsupported"):
        try:
            var_tick()
        except Exception as e:
            print("var_tick error:", e, flush=True)
        if amman_now() > var_off_at + datetime.timedelta(minutes=5):
            break
        time.sleep(20)


if VAR_ENABLED:
    threading.Thread(target=_var_loop, daemon=True).start()

# ---------------------------------------------------------------- 1. wait
while amman_now() < t0:
    left = int((t0 - amman_now()).total_seconds())
    flush(status="scheduled", phase="scheduled", percent=0,
          message=f"scheduled - recording starts in {left // 60} min")
    time.sleep(min(POLL, max(5, left), 30 if VAR_ENABLED else POLL))

# ------------------------------------------------- 2. pull as segments close
fails = {}
while True:
    now = amman_now()
    try:
        items = search(t0, min(now, t1 + datetime.timedelta(seconds=LOOKAHEAD)))
    except Exception as e:
        flush(status="recording", phase="recording", message=f"camera search failed, retrying: {str(e)[:80]}")
        if now > t1 + datetime.timedelta(seconds=CLOSE_DEADLINE + 3600):
            break                   # an hour of a dead camera: let the job report it
        time.sleep(POLL)
        continue

    newest = items[-1]["name"] if items else None
    inwin = [it for it in items
             if ts(it.get("startTime")) and ts(it["startTime"]) < t1
             and (ts(it.get("endTime")) is None or ts(it["endTime"]) > t0)]
    closed = [it for it in inwin if it["name"] != newest]
    # 2026-11-29: measured GB per footage hour (disk_budget.py reserves this booking's disk from it)
    try:
        _b = sum(int(it.get("fileSize") or 0) for it in closed)
        _s = sum((ts(it["endTime"]) - ts(it["startTime"])).total_seconds() for it in closed
                 if ts(it.get("startTime")) and ts(it.get("endTime")))
        if _s > 300 and _b:
            state["gbPerHour"] = round(_b / 1e9 / (_s / 3600.0), 2)
            state["assemblyFactor"] = 2.0
    except Exception:
        pass

    todo = [it for it in closed if not cached_ok(it) and fails.get(it["name"], 0) < 5]
    past_end = now >= t1
    # 2026-09-26: this check used to skip downloads SILENTLY. On 2026-09-25 the
    # disk sat under MIN_FREE_MB for ~35 min of a match and the card said
    # "recording" the whole time. Say so, and let replay-alert.sh page on it.
    fmb = free_mb()
    disk_paused = bool(todo) and fmb < MIN_FREE_MB
    if disk_paused != bool(state.get("paused")):
        print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
              f"PAUSED: disk {fmb} MB free < {MIN_FREE_MB}" if disk_paused else "resumed: disk ok",
              flush=True)
    state["paused"] = "disk" if disk_paused else None
    pause_msg = (f"PAUSED - server disk low ({fmb / 1000:.1f} GB free, needs "
                 f"{MIN_FREE_MB / 1000:.0f} GB). {len(todo)} segment(s) waiting; "
                 f"the footage is safe on the camera's SD card") if disk_paused else None
    if disk_paused:
        flush(status="recording", phase="recording", message=pause_msg)
    if todo and not disk_paused:
        # Share the camera fairly with on-demand pulls: same lock as sdpull_cli_job.
        with open(f"/run/lock/sdpull-{CAM}.pull.lock", "w") as lk:
            try:
                fcntl.flock(lk, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                flush(status="recording", phase="recording",
                      message="waiting for another footage request on this camera to finish")
                fcntl.flock(lk, fcntl.LOCK_EX)
            # cam1/cam2 firmware throttles EACH download flow to ~0.4-0.8 MB/s,
            # while a footage-hour is ~4.6 GB (1.28 MB/s to keep pace). One
            # stream fell behind in the first live test (2026-09-21), so pull
            # WORKERS segments at once, as sdpull_cli_job does.
            from concurrent.futures import ThreadPoolExecutor

            def _one(it):
                # 2026-12-02: sdpace gate (see /opt/replay/sdpace/sdpace.py). Fails open.
                try:
                    sys.path.insert(0, "/opt/replay/sdpace")
                    import sdpace
                    sdpace.wait(CAM, it.get("name"), lambda m: flush(message=m))
                except Exception:
                    pass
                dst = os.path.join(CDIR, it["name"] + ".mp4")
                try:
                    if LINK:    # 2026-12-04: Replay-link kit camera, shell fallback (linkpull.py)
                        _lp.download(LINK, it["name"], dst, STREAM,
                                     lambda: cli("vod", "download", it["name"], "-o", dst, "--stream", STREAM))
                    else:
                        cli("vod", "download", it["name"], "-o", dst, "--stream", STREAM)
                    if not cached_ok(it):
                        raise RuntimeError("short file")
                    return it["name"], True
                except Exception:
                    try:
                        os.remove(dst)
                    except OSError:
                        pass
                    return it["name"], False

            from concurrent.futures import as_completed
            lead = ("match finished - copying the last footage off the camera"
                    if past_end else "saving footage as it is recorded")
            flush(status="recording", phase="recording",
                  message=f"{lead} (0 of {len(todo)} segment(s) done)")
            with ThreadPoolExecutor(max_workers=WORKERS) as ex:
                futs = [ex.submit(_one, it) for it in todo]
                ndone = 0
                for fu in as_completed(futs):
                    name, ok = fu.result()
                    ndone += 1
                    if ok:
                        if name not in state["cachedSegments"]:
                            state["cachedSegments"].append(name)
                    else:
                        fails[name] = fails.get(name, 0) + 1
                    flush(message=f"{lead} ({ndone} of {len(todo)} segment(s) done)")

    ncached = sum(1 for it in inwin if cached_ok(it))
    all_closed = bool(inwin) and all(it["name"] != newest for it in inwin)
    past_end = now >= t1
    if past_end and all_closed and ncached == len(inwin):
        break
    if past_end and now > t1 + datetime.timedelta(seconds=CLOSE_DEADLINE):
        break                       # last segment never closed: finalise what exists
    pct = 0
    if now > t0:
        pct = int(min(1.0, (now - t0) / (t1 - t0)) * 80)
    if past_end and inwin:
        pct = 80 + int(5 * ncached / len(inwin))
    if pause_msg:
        msg = pause_msg
    elif not past_end:
        msg = f"{ncached} of {len(inwin)} segments saved - match in progress"
    elif ncached < len(inwin) - (0 if all_closed else 1):
        msg = (f"match finished - {ncached} of {len(inwin)} segments saved, "
               f"copying the rest off the camera")
    else:
        msg = f"{ncached} of {len(inwin)} segments saved - waiting for the camera to close the last segment"
    flush(status="recording", phase="recording", percent=pct, message=msg)
    time.sleep(POLL)

# -------------------------------------------- 3. hand over to the normal job
if _cancelled():
    sys.exit(0)     # 2026-12-04: a cancelled match is never assembled or published (cancel closes VAR itself)
# VAR stays open until VAR_TAIL after the whistle even if the footage is ready
# sooner; a detached timer closes it so delivery is not held back.
if VAR_ENABLED and state["var"].get("state") == "on":
    wait = max(0, int((var_off_at - amman_now()).total_seconds()))
    subprocess.Popen(["/bin/sh", "-c", f"sleep {wait}; /opt/replay/var_mode.py stop {CAM} {JOB}"],
                     stdout=open(f"/var/log/replay-scheduled-{JOB}.log", "a"),
                     stderr=subprocess.STDOUT, start_new_session=True)
    state["var"]["state"] = "closing"
flush(status="queued", phase="queued", percent=85, message="match finished - assembling")
cached_names = list(state.get("cachedSegments", []))
rc = subprocess.call(["/opt/replay/venv/bin/python3", "/opt/replay/sdpull_cli_job.py",
                      CAM, START_S, END_S, TITLE, JOB])
# sdpull_cli_job rewrote the JSON; record that the window was pre-booked.
try:
    d = json.load(open(JPATH))
    d["scheduled"] = True
    tmp = JPATH + ".tmp"
    json.dump(d, open(tmp, "w"))
    os.replace(tmp, JPATH)
except Exception:
    pass
# 2026-11-29: only after a delivered job. On failure the cache links stay, so a rerun of the same
# job id (scheduled_resume.py or the app's retry) assembles from them instead of the SD card, which
# may have wrapped by then. sdpull_cli_job.py itself frees them once joined.mp4 is validated.
if rc == 0:
    for n in cached_names:
        try:
            os.remove(os.path.join(CDIR, n + ".mp4"))
        except OSError:
            pass
sys.exit(rc)
