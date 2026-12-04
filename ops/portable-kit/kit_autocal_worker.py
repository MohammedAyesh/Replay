#!/opt/replay/venv/bin/python
"""Measure the pitch for portable-camera set-ups whose footage and analysis are in.

cron (*/10):  /opt/replay/autocal/bin/kit_autocal_worker.py >> /var/log/replay-kit-autocal.log 2>&1

  GET  {REPLAY_API_BASE}/api/worker/kit-setups/pending          (x-worker-key)
  run  autocal_session.py --guid <video> --t0 --t1 --job <analysis job> --mast-height <typed> [--lens <camera's lens>]
  POST {REPLAY_API_BASE}/api/worker/kit-setups/<id>/calibration  {ok, lengthM, widthM, ..., pitchModel}

The saved pitch size is deliberately NOT given to autocal: the app compares the measurement
with it (3% rule), which only means something if the measurement didn't start from it.
One set-up at a time (flock); a set-up whose analysis isn't done yet is left for the next run.

2026-12-04 (Replay Cameras v2, contract P4/P5; docs/portable-cameras/calibration-2026-12-04.md):
  * analyse = false: not measured; the worker posts {ok: false} so the app moves it on (it stayed in measuring before).
  * pitchMarks (the person's corner dots) with verdict "pass": the dots ARE the measurement. They are refitted with
    /opt/replay/onboard/pitch_fit.py (same model and lens profile as when they were placed) and posted at once,
    without waiting for the analysis and without auto-measuring. Dots with verdict "review" do not stop auto-measuring;
    if auto-measuring fails, the dots' fit is posted instead, with a warning, so the owner looks at it.
  * Auto-measuring uses the camera's lens profile (/opt/replay/onboard/lenses/<cam>_<mode>.json) when there is one:
    LENS_DUO3 with the profile's focal scale, vertical centre and aspect goes to autocal_session.py --lens (its polish
    stage). Cameras without a profile run exactly as before.
  The API calls are unchanged; the worker only reads the new pending fields pitchMarks (or pitch_marks), analyse and,
  if the API sends it, recordMode ("8k" | "4k").
2026-12-04 review:
  * The mode comes from: the API's recordMode; the recording's own source width (sourceGeometry in its pull job under
    /opt/replay/jobs/hq, as kit_api.py reads it); pitchMarks.mode or a full-size still's width (7680 / 4096). Unknown
    mode -> NO profile (stock lens), never "the camera's only profile": cam3's 8K lens must not touch 4K footage.
  * Each set-up is handled on its own: malformed pitchMarks or a refit that fails or times out falls back to
    auto-measuring; an autocal timeout or any unexpected error posts {ok: false, error} for that set-up and the run
    goes on to the next one.
"""
import fcntl
import glob
import json
import os
import subprocess
import sys
import urllib.request

ENV = "/etc/replay/gpu-worker.env"
SESSION = "/opt/replay/autocal/src/autocal_session.py"
AUTOCAL_SRC = "/opt/replay/autocal/src"
PITCH_FIT = "/opt/replay/onboard/pitch_fit.py"
LENSES = os.environ.get("ONBOARD_LENS_DIR", "/opt/replay/onboard/lenses")
PY = "/opt/replay/venv/bin/python"
DONE_ANALYSIS = {"succeeded", "complete", "completed", "done"}
FAILED_ANALYSIS = {"failed", "cancelled"}
LOCK = "/run/lock/kit-autocal.lock"
SESSIONS = "/opt/replay/autocal/sessions"
MODE_OF_WIDTH = {7680: "8k", 4096: "4k"}
JOBS_DIR = "/opt/replay/jobs/hq"       # pull jobs (sdpull_cli_job.py): sourceGeometry = the recording's own size
DOTS_TIMEOUT = 180
SESSION_TIMEOUT = 1800


def env(name):
    for line in open(ENV):
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit(f"{name} missing from {ENV}")


def api(method, path, body=None):
    req = urllib.request.Request(env("REPLAY_API_BASE").rstrip("/") + "/api" + path, method=method,
                                 data=json.dumps(body).encode() if body is not None else None,
                                 headers={"content-type": "application/json", "x-worker-key": env("ANALYSIS_WORKER_KEY")})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"{}")


def wall_minutes(local):
    d, t = local.split(" ")
    y, m, dd = map(int, d.split("-"))
    hh, mm = map(int, t.split(":")[:2])
    import datetime
    return int(datetime.datetime(y, m, dd, hh, mm).timestamp() // 60)


def window(s):
    """10 minutes of play, starting 10 minutes in (players settled, light the same as the match)."""
    dur = max(0, (wall_minutes(s["endLocal"]) - wall_minutes(s["startLocal"])) * 60)
    t0 = min(600.0, dur * 0.3)
    t1 = min(t0 + 600.0, dur * 0.9)
    return t0, t1


def summary(out):
    cal = json.load(open(os.path.join(out, "calibration.json")))
    pol = cal.get("polished") or {}
    pitch = pol.get("pitch") or cal.get("pitch") or {}
    cam = pol.get("camera") or cal.get("camera") or {}
    checks = cal.get("checks") or {}
    verdict = cal.get("verdict") or {}
    if verdict.get("status") == "fail":
        return {"ok": False, "error": verdict.get("line") or "We couldn't measure the pitch from this recording."}
    warnings = list(dict.fromkeys((checks.get("warnings") or []) + (verdict.get("reasons") or [])))
    model = json.load(open(os.path.join(out, "pitchmodel.json")))
    aspect = checks.get("circle_aspect")
    return {
        "ok": True,
        "lengthM": pitch.get("length_m"), "widthM": pitch.get("width_m"),
        "tiltDeg": cam.get("tilt_deg"), "rollDeg": cam.get("roll_deg"),
        "linesPx": checks.get("line_rms_worst_px"),
        "circleAspectPct": (abs(aspect - 1) * 100) if isinstance(aspect, (int, float)) else None,
        "statureM": checks.get("stature_median"),
        "warnings": warnings[:10],
        "pitchModel": model,
    }


# ─── lens profile + dots (2026-12-04) ─────────────────────────────────────────

def marks_of(s):
    m = s.get("pitchMarks", s.get("pitch_marks"))
    return m if isinstance(m, dict) else None


def _mode(v):
    v = str(v or "").lower()
    return v if v in ("8k", "4k") else None


def recording_mode(guid):
    """8k | 4k | None from the recording's own source width: the pull job that made this Bunny video writes
    sourceGeometry ("7680,2160" for an 8K recording scaled to 3840 before upload; sdpull_cli_job.py). The same look-up
    as kit_api.py's _recording_mode."""
    if not guid:
        return None
    for p in glob.glob(os.path.join(JOBS_DIR, "cam*", "*.json")):
        try:
            d = json.load(open(p))
        except (OSError, ValueError):
            continue
        if isinstance(d, dict) and d.get("videoId") == guid and d.get("sourceGeometry"):
            try:
                return MODE_OF_WIDTH.get(int(str(d["sourceGeometry"]).replace("x", ",").split(",")[0]))
            except ValueError:
                return None
    return None


def marks_mode(marks):
    """the mode of the still the dots were placed on: pitchMarks.mode, else a full-size still's width."""
    marks = marks or {}
    m = _mode(marks.get("mode"))
    if m:
        return m
    try:
        return MODE_OF_WIDTH.get(int(marks.get("imageWidth")))
    except (TypeError, ValueError):
        return None


def footage_mode(s):
    """8k | 4k | None for the recording: the API's recordMode if sent, else the recording's source width (pull job),
    else the mode of the still the dots were placed on (same camera, same game). None -> no lens profile."""
    return _mode(s.get("recordMode") or s.get("mode")) or recording_mode(s.get("videoId")) or marks_mode(marks_of(s))


def dots_mode(s):
    """the mode for refitting the dots: the still's own (pitchMarks.mode or its full-size width), else the recording's
    (a 3840-wide frame of the game has the recording's mode)."""
    return marks_mode(marks_of(s)) or _mode(s.get("recordMode") or s.get("mode")) or recording_mode(s.get("videoId"))


def lens_profile(cam, mode):
    """the camera's lens profile for this mode, or None. Mode unknown -> None (stock lens): an 8K profile on 4K
    footage would be worse than the stock lens."""
    if not mode:
        return None
    f = os.path.join(LENSES, f"{cam}_{mode}.json")
    return f if os.path.isfile(f) else None


def autocal_lens(profile_path, out):
    """LENS_DUO3 (camera.py, the lens every profile is measured against) with the profile applied, as the full lens
    JSON autocal_session.py --lens / polish.py read. -> path"""
    sys.path.insert(0, AUTOCAL_SRC)
    from camera import LENS_DUO3  # noqa: E402
    P = json.load(open(profile_path))
    pl = P.get("lens", P)
    LP = dict(LENS_DUO3)
    LP["f"] = LENS_DUO3["f"] * float(pl.get("focalScale", 1.0))
    LP["cy"] = LENS_DUO3["cy"] + float(pl.get("dcyPx", 0.0))
    LP["ar"] = LENS_DUO3["ar"] * float(pl.get("aspectScale", 1.0))
    LP.update({"a3": 0.0, "e3": 0.0, "name": "%s + %s" % (LENS_DUO3.get("name", "LENS_DUO3"), os.path.basename(profile_path)),
               "stature_adult": 1.75})
    os.makedirs(out, exist_ok=True)
    path = os.path.join(out, "lens_profile_autocal.json")
    json.dump(LP, open(path, "w"), indent=1)
    return path


def dots_body(s, cam, mode, out, warning=None):
    """refit the person's dots with pitch_fit.py -> (calibration body or None, verdict). Never raises: malformed
    pitchMarks, a refit that crashes or takes too long all give (None, None), and the set-up is measured automatically."""
    try:
        m = marks_of(s)
        req = {"points": m["points"], "imageWidth": m["imageWidth"], "imageHeight": m["imageHeight"],
               "lengthM": m["lengthM"], "widthM": m["widthM"], "mastHeightM": m["mastHeightM"]}
        if mode:
            req.update(cam=cam, mode=mode)
        else:
            req["lensProfile"] = "stock"       # mode unknown: the stock lens, never another mode's profile
        os.makedirs(out, exist_ok=True)
        rq, ro = os.path.join(out, "dots.req.json"), os.path.join(out, "dots.out.json")
        if os.path.exists(ro):
            os.unlink(ro)
        json.dump(req, open(rq, "w"))
        r = subprocess.run([PY, PITCH_FIT, rq, ro], capture_output=True, text=True, timeout=DOTS_TIMEOUT)
        if r.returncode != 0 or not os.path.exists(ro):
            print("dots refit failed:", (r.stderr or r.stdout).strip()[-400:])
            return None, None
        res = json.load(open(ro))
    except (KeyError, TypeError, ValueError, OSError, subprocess.TimeoutExpired) as e:
        print("dots refit not possible: %s: %s" % (type(e).__name__, str(e)[:200]))
        return None, None
    if res.get("verdict") not in ("pass", "review") or not res.get("pitchModel"):
        return None, res.get("verdict")
    pl = res.get("placement") or {}
    warnings = [w for w in (res.get("warnings") or []) if w][:9]
    if res["verdict"] == "review" and not warning:
        warning = "Your corner dots were close, not exact: check the lines."
    if warning:
        warnings.insert(0, warning)
    return {"ok": True, "lengthM": res["lengthM"], "widthM": res["widthM"], "tiltDeg": pl.get("tiltDeg"),
            "rollDeg": pl.get("rollDeg"), "linesPx": res.get("rmsPx"), "warnings": warnings,
            "pitchModel": res["pitchModel"], "source": "dots"}, res["verdict"]


def post(sid, body):
    print(sid, api("POST", f"/worker/kit-setups/{sid}/calibration", body))


def handle(s):
    """one set-up. Raises only on unexpected errors; main() turns those into a posted error for this set-up."""
    sid = s["setupId"]
    if s.get("analyse") is False:
        # Never measurable: answer it, or it stays in "measuring" for good. The API moves an unanalysed game on to
        # where it belongs (approved) and keeps its calibration; it no longer lists them (2026-12-04 fix).
        print(f"setup {sid}: analyse is off; not measured")
        post(sid, {"ok": False, "error": "Analysis is off for this game, so the pitch isn't measured automatically."})
        return
    cam = str(s["cameraId"]).replace("camera", "cam")
    out = os.path.join(SESSIONS, f"kit-setup-{sid}")
    marks = marks_of(s)
    dots_verdict = (marks or {}).get("verdict")
    if dots_verdict == "pass":
        body, v = dots_body(s, cam, dots_mode(s), out)
        if body:
            print(sid, "dots", v)
            post(sid, body)
            return
        print(f"setup {sid}: dots passed when placed but the refit says {v}; measuring automatically")
    status = (s.get("analysisStatus") or "").lower()
    if status in FAILED_ANALYSIS:
        post(sid, {"ok": False, "error": "The match analysis failed, so the pitch couldn't be measured."})
        return
    if status not in DONE_ANALYSIS or not s.get("analysisJobId"):
        print(f"setup {sid}: analysis {status or 'not queued'}; later")
        return
    t0, t1 = window(s)
    if t1 - t0 < 120:
        post(sid, {"ok": False, "error": "The recording is too short to measure the pitch."})
        return
    cmd = [PY, SESSION, "--guid", s["videoId"], "--t0", str(t0), "--t1", str(t1), "--job", str(s["analysisJobId"]),
           "--mast-height", str(s["mastHeightM"]), "--cam", cam, "--label", f"kit-setup-{sid}", "--out", out]
    mode = footage_mode(s)
    prof = lens_profile(cam, mode)
    if prof:
        cmd += ["--lens", autocal_lens(prof, out)]
    print(f"setup {sid}: footage mode {mode or 'unknown'}, lens {os.path.basename(prof) if prof else 'stock'}")
    for f in ("calibration.json", "pitchmodel.json"):        # never read a previous attempt's result
        try:
            os.unlink(os.path.join(out, f))
        except OSError:
            pass
    print("RUN", " ".join(cmd))
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=SESSION_TIMEOUT)
        print(r.stdout[-1500:], r.stderr[-800:])
        tail = (r.stderr.strip().splitlines() or [""])[-1][:200]
    except subprocess.TimeoutExpired:
        tail = "measuring did not finish in time"
    try:
        body = summary(out)
    except (OSError, ValueError, KeyError) as e:
        body = {"ok": False, "error": "We couldn't measure the pitch: %s" % (tail or str(e)[:200])}
    if not body.get("ok") and dots_verdict == "review":
        dbody, _ = dots_body(s, cam, dots_mode(s), out,
                             warning="Measured from your corner dots (they were close, not exact): check the lines.")
        if dbody:
            body = dbody
    post(sid, body)


def main():
    lock = open(LOCK, "w")
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return
    for s in api("GET", "/worker/kit-setups/pending").get("setups", []):
        # one set-up's bad data or failure must not stop the others (2026-12-04 review)
        sid = s.get("setupId") if isinstance(s, dict) else None
        try:
            handle(s)
        except Exception as e:  # noqa: BLE001
            print(f"setup {sid}: {type(e).__name__}: {str(e)[:300]}", file=sys.stderr)
            if sid is None:
                continue
            try:
                post(sid, {"ok": False, "error": "We couldn't measure the pitch (%s). Mark the pitch with the corner "
                                                 "dots, or ask Replay support." % type(e).__name__})
            except Exception as e2:  # noqa: BLE001 - API down: try again next run
                print(f"setup {sid}: could not post the error: {e2}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:  # noqa: BLE001 - cron log
        print("kit autocal:", e, file=sys.stderr)
        sys.exit(1)
