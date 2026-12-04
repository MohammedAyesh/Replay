#!/opt/replay/venv/bin/python3
"""Cron (every 5 min): relaunch footage pulls whose process died.

scheduled_pull.py records its pid in the job JSON. A VPS reboot or a crash
leaves the JSON at 'scheduled'/'recording' with a dead pid; the booking would
then silently never happen. Relaunching is safe: segments already in the cache
are not downloaded again. Added 2026-09-21 with the owner console.

2026-11-29: also relaunches sdpull_cli_job.py jobs (on-demand pulls, and bookings after the
whistle) left at 'queued'/'running' by a dead process. sdpull_cli_job.py now resumes from its
WORK folder (complete segments, joined.mp4 or final.mp4 with their markers), so a relaunch costs
only what is missing. At most MAX_RELAUNCH relaunches per job; job files untouched for 48 h are
left alone (old relics). The 8K hand-over (phase publish-8k, streamless.py) is not relaunched here.
"""
import glob, json, os, subprocess, time

MAX_RELAUNCH = 3


def alive(pid, needle):
    try:
        os.kill(int(pid), 0)
        return needle in open(f"/proc/{pid}/cmdline", "rb").read()
    except Exception:
        return False


def bump(p, d):
    d["relaunches"] = int(d.get("relaunches") or 0) + 1
    d["relaunchedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    tmp = p + ".resume.tmp"
    json.dump(d, open(tmp, "w"))
    os.replace(tmp, p)


for p in glob.glob("/opt/replay/jobs/hq/*/*.json"):
    try:
        d = json.load(open(p))
        age = time.time() - os.path.getmtime(p)
    except Exception:
        continue
    st = d.get("status")
    pid = d.get("pid")
    r = d.get("requested") or {}
    # 2026-12-04: control.py's cancel writes <jobId>.cancelling before it kills the job and only then (after VAR
    # stop and the Bunny delete) the cancelled JSON. A job in between must not be relaunched.
    if st in ("cancelled", "cancelling") or os.path.exists(p[:-len(".json")] + ".cancelling"):
        continue
    if st in ("scheduled", "recording"):
        if pid and alive(pid, b"scheduled_pull.py"):
            continue
        # just created by control.py, scheduled_pull.py not yet written its pid
        if not pid and age < 180:
            continue
        print("relaunching", d.get("jobId"), d.get("cam"), r.get("start"), r.get("end"), flush=True)
        log = open(f"/var/log/replay-scheduled-{d.get('jobId')}.log", "a")
        subprocess.Popen(["/opt/replay/scheduled_pull.py", d["cam"], r["start"], r["end"],
                          d.get("title") or d["jobId"], d["jobId"]],
                         stdout=log, stderr=log, start_new_session=True)
        continue
    if st in ("queued", "running") and d.get("source") == "cli" and d.get("phase") != "publish-8k":
        if age > 48 * 3600:
            continue                      # relic, nobody writes it
        if not pid:
            continue                      # written by the old sdpull_cli_job.py (no pid): cannot tell
        if alive(pid, b"sdpull_cli_job.py") or alive(pid, b"scheduled_pull.py"):
            continue
        if age < 120:
            continue
        if int(d.get("relaunches") or 0) >= MAX_RELAUNCH:
            continue                      # replay-alert's job-stuck check pages on it
        if not (r.get("start") and r.get("end")):
            continue
        print("resuming pull", d.get("jobId"), d.get("cam"), r.get("start"), r.get("end"),
              "phase", d.get("phase"), "relaunch", int(d.get("relaunches") or 0) + 1, flush=True)
        bump(p, d)
        log = open(f"/var/log/replay-sdpull-{d.get('jobId')}.log", "a")
        subprocess.Popen(["/opt/replay/venv/bin/python3", "/opt/replay/sdpull_cli_job.py",
                          d["cam"], r["start"], r["end"], d.get("title") or d["jobId"], d["jobId"]],
                         stdout=log, stderr=log, start_new_session=True)
