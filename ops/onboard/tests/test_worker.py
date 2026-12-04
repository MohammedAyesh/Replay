#!/opt/replay/venv/bin/python
"""test_worker.py - kit_autocal_worker.py with the API and autocal faked (vps1, /tmp/pc2-calib).

  test_worker.py <kit_autocal_worker.py> <onboard dir>
Nothing outside /tmp/pc2-calib is written: lock, sessions, pull-job dir, lens dir and pitch_fit are pointed into it.
Prints one CHECK line per expectation and exits 1 if any fails.
"""
import importlib.util
import json
import os
import shutil
import sys

W, OB = sys.argv[1], sys.argv[2]
T = "/tmp/pc2-calib/out/worker"
shutil.rmtree(T, ignore_errors=True)
os.makedirs(T + "/jobs/cam3")
spec = importlib.util.spec_from_file_location("worker", W)
K = importlib.util.module_from_spec(spec); spec.loader.exec_module(K)
K.LOCK = T + "/kit-autocal.lock"
K.SESSIONS = T + "/sessions"
K.JOBS_DIR = T + "/jobs"
K.PITCH_FIT = OB + "/pitch_fit.py"
K.LENSES = OB + "/lenses"
os.environ["ONBOARD_LENS_DIR"] = OB + "/lenses"           # pitch_fit's own look-up
FAKE = T + "/fake_session.py"                              # a passing autocal result; records its argv
open(FAKE, "w").write("""import json, os, sys
a = sys.argv; out = a[a.index('--out') + 1]; os.makedirs(out, exist_ok=True)
json.dump(a[1:], open(os.path.join(out, 'argv.json'), 'w'))
json.dump({'verdict': {'status': 'pass'}, 'pitch': {'length_m': 39.0, 'width_m': 20.0}, 'camera': {'tilt_deg': 25}, 'checks': {}},
          open(os.path.join(out, 'calibration.json'), 'w'))
json.dump({'calibrationId': 'auto', 'fittedAt': '2026-12-04T00:00:00Z', 'calibratedAspectRatio': 3.5556,
           'pitchWidthMetres': 39.0, 'pitchHeightMetres': 20.0, 'grid': [[{'x': 0, 'y': 0}] * 2] * 2}, open(os.path.join(out, 'pitchmodel.json'), 'w'))
""")
SLOW = T + "/slow.py"
open(SLOW, "w").write("import time; time.sleep(30)\n")
K.SESSION = FAKE
# pull jobs: the recordings' own geometry (sdpull_cli_job.py sourceGeometry)
json.dump({"videoId": "guid-8k", "sourceGeometry": "7680,2160"}, open(T + "/jobs/cam3/a.json", "w"))
json.dump({"videoId": "guid-4k", "sourceGeometry": "4096,1152"}, open(T + "/jobs/cam3/b.json", "w"))
open(T + "/jobs/cam3/broken.json", "w").write("{not json")

m = json.load(open("/tmp/pc2-calib/data/req_cam3_m.json"))
order = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]
dots = [m["points"][k] for k in order]
marks = {"points": dots, "imageWidth": 7680, "imageHeight": 2160, "lengthM": 39.13, "widthM": 20.37, "mastHeightM": 4.0,
         "verdict": "pass", "rmsPx": 14.9, "fix": None, "at": "2026-12-04T10:00:00Z", "source": "live"}
frame = dict(marks, imageWidth=3840, imageHeight=1080, points=[{"x": p["x"] / 2, "y": p["y"] / 2} for p in dots], source="game")
base = {"cameraId": "camera3", "videoId": "guid-unknown", "startLocal": "2026-12-01 21:34", "endLocal": "2026-12-01 22:00",
        "mastHeightM": 4.0, "analysisJobId": 7, "analysisStatus": "succeeded", "analyse": True}
waiting = {"analysisStatus": "running", "analysisJobId": None}
SETUPS = [
    dict(base, setupId=1, analyse=False, pitchMarks=marks),                          # analyse off: skipped
    dict(base, setupId=2, pitchMarks=marks, **waiting),                              # passed dots win at once (8K still)
    dict(base, setupId=3, pitchMarks=dict(marks, verdict="fail"), videoId="guid-8k"),  # auto, recording 8K -> cam3_8k lens
    dict(base, setupId=4),                                                           # auto, mode unknown -> stock lens
    dict(base, setupId=5, videoId="guid-4k"),                                        # auto, cam3 recorded 4K -> stock (no cam3_4k)
    dict(base, setupId=6, cameraId="camera1", videoId="guid-8k"),                    # no cam1 profile -> command as before
    dict(base, setupId=7, pitchMarks=dict(marks, verdict="review"), **waiting),      # review dots: wait for auto
    dict(base, setupId=8, pitchMarks={"verdict": "pass", "imageWidth": 7680}, **waiting),  # malformed marks: no crash, later
    dict(base, setupId=9, pitchMarks=dict(marks, points="garbage"), **waiting),     # pitch_fit refuses: no crash, later
    {"setupId": 10, "analyse": True},                                                # no cameraId: error posted, run goes on
    dict(base, setupId=11, pitchMarks=frame, **waiting),                             # 3840 game frame, mode unknown -> stock
    dict(base, setupId=12, pitchMarks=frame, videoId="guid-8k", **waiting),          # 3840 game frame of an 8K recording
    dict(base, setupId=13, pitchMarks=dict(frame, mode="8k"), **waiting),            # PitchMarks.mode given
]
posts = []


def api(method, path, body=None):
    if method == "GET":
        return {"setups": SETUPS}
    posts.append((int(path.split("/")[3]), body)); return {"status": "ok"}


K.api = api
fails = []


def check(name, ok, detail=""):
    print("CHECK %-4s %s %s" % ("ok" if ok else "FAIL", name, detail))
    if not ok:
        fails.append(name)


def argv(sid):
    p = os.path.join(K.SESSIONS, "kit-setup-%d" % sid, "argv.json")
    return json.load(open(p)) if os.path.exists(p) else None


def dreq(sid):
    p = os.path.join(K.SESSIONS, "kit-setup-%d" % sid, "dots.req.json")
    return json.load(open(p)) if os.path.exists(p) else None


K.main()
P = {sid: b for sid, b in posts}
check("1 analyse=false: nothing posted", 1 not in P)
check("2 passed dots posted without waiting", (P.get(2) or {}).get("source") == "dots" and P[2]["ok"],
      json.dumps({k: v for k, v in (P.get(2) or {}).items() if k != "pitchModel"})[:160])
check("2 dots refit with cam3 + mode 8k", (dreq(2) or {}).get("mode") == "8k" and dreq(2).get("cam") == "cam3")
for sid, want in ((3, "lens_profile_autocal.json"), (4, None), (5, None), (6, None)):
    a = argv(sid) or []
    got = os.path.basename(a[a.index("--lens") + 1]) if "--lens" in a else None
    check("%d autocal lens %s" % (sid, want or "stock (no --lens)"), got == want and (P.get(sid) or {}).get("ok"), "got %s" % got)
lp = os.path.join(K.SESSIONS, "kit-setup-3", "lens_profile_autocal.json")
check("3 lens file is LENS_DUO3 x 0.957", os.path.exists(lp) and abs(json.load(open(lp))["f"] / 1294.1065972795159 - 0.957) < 1e-9)
check("7 review dots wait for the analysis", 7 not in P)
check("8 malformed pitchMarks: no crash, not posted (waits for auto)", 8 not in P)
check("9 refused points: no crash, not posted", 9 not in P)
check("10 broken set-up: error posted", (P.get(10) or {}).get("ok") is False, (P.get(10) or {}).get("error", ""))
check("11 game frame, mode unknown: dots refit with the stock lens",
      (dreq(11) or {}).get("lensProfile") == "stock" and (P.get(11) or {}).get("ok"))
check("12 game frame of an 8K recording: refit in 8k", (dreq(12) or {}).get("mode") == "8k" and (P.get(12) or {}).get("ok"))
check("13 PitchMarks.mode used", (dreq(13) or {}).get("mode") == "8k" and (P.get(13) or {}).get("ok"))
check("set-ups after the broken one still handled", 11 in P and 12 in P and 13 in P)

# second run: everything times out (refit and autocal). Each set-up gets its own answer; nothing aborts the run.
posts.clear()
K.PITCH_FIT, K.DOTS_TIMEOUT, K.SESSION, K.SESSION_TIMEOUT = SLOW, 2, SLOW, 2
SETUPS[:] = [dict(base, setupId=20, pitchMarks=marks),               # refit times out -> auto -> times out -> error
             dict(base, setupId=21),                                 # auto times out -> error
             dict(base, setupId=22, analyse=False)]
K.main()
P = {sid: b for sid, b in posts}
check("20 refit + autocal time out: error posted", (P.get(20) or {}).get("ok") is False, (P.get(20) or {}).get("error", ""))
check("21 autocal times out: error posted, run continued", (P.get(21) or {}).get("ok") is False and 22 not in P,
      (P.get(21) or {}).get("error", ""))
print("RESULT", "all ok" if not fails else "FAILED: " + ", ".join(fails))
sys.exit(1 if fails else 0)
