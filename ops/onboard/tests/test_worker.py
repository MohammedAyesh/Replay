#!/opt/replay/venv/bin/python
"""test_worker.py - kit_autocal_worker.py's new paths, with the API and autocal faked (vps1, /tmp/pc2-calib).

  test_worker.py <kit_autocal_worker.py> <onboard dir>
Nothing outside /tmp/pc2-calib is written: lock, sessions, lens dir and pitch_fit are pointed into it.
"""
import importlib.util
import json
import os
import sys

W, OB = sys.argv[1], sys.argv[2]
T = "/tmp/pc2-calib/out/worker"
os.makedirs(T, exist_ok=True)
spec = importlib.util.spec_from_file_location("worker", W)
K = importlib.util.module_from_spec(spec); spec.loader.exec_module(K)
K.LOCK = T + "/kit-autocal.lock"
K.SESSIONS = T + "/sessions"
K.PITCH_FIT = OB + "/pitch_fit.py"
K.LENSES = OB + "/lenses"
os.environ["ONBOARD_LENS_DIR"] = OB + "/lenses"           # for pitch_fit's own look-up
fake = T + "/fake_session.py"                              # writes a passing autocal result, records its argv
open(fake, "w").write("""import json, os, sys
a = sys.argv; out = a[a.index('--out') + 1]; os.makedirs(out, exist_ok=True)
json.dump(a[1:], open(os.path.join(out, 'argv.json'), 'w'))
json.dump({'verdict': {'status': 'pass'}, 'pitch': {'length_m': 39.0, 'width_m': 20.0}, 'camera': {'tilt_deg': 25}, 'checks': {}},
          open(os.path.join(out, 'calibration.json'), 'w'))
json.dump({'calibrationId': 'auto', 'fittedAt': '2026-12-04T00:00:00Z', 'calibratedAspectRatio': 3.5556,
           'pitchWidthMetres': 39.0, 'pitchHeightMetres': 20.0, 'grid': [[{'x': 0, 'y': 0}] * 2] * 2}, open(os.path.join(out, 'pitchmodel.json'), 'w'))
""")
K.SESSION = fake

m = json.load(open("/tmp/pc2-calib/data/req_cam3_m.json"))
order = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]
dots = [m["points"][k] for k in order]
marks = {"points": dots, "imageWidth": 7680, "imageHeight": 2160, "lengthM": 39.13, "widthM": 20.37, "mastHeightM": 4.0,
         "verdict": "pass", "rmsPx": 14.9, "fix": None, "at": "2026-12-04T10:00:00Z", "source": "live"}
bad = dict(marks, verdict="fail")
review = dict(marks, verdict="review")
base = {"cameraId": "camera3", "videoId": "guid", "startLocal": "2026-12-01 21:34", "endLocal": "2026-12-01 22:00",
        "mastHeightM": 4.0, "analysisJobId": 7, "analysisStatus": "succeeded"}
SETUPS = [
    dict(base, setupId=1, analyse=False, pitchMarks=marks),                    # skip: analyse off
    dict(base, setupId=2, analyse=True, pitchMarks=marks, analysisStatus="running", analysisJobId=None),  # dots win, no wait
    dict(base, setupId=3, analyse=True, pitchMarks=bad),                       # failed dots: auto, with cam3 8k lens
    dict(base, setupId=4, analyse=True),                                       # no dots, mode unknown: cam3's only profile
    dict(base, setupId=5, analyse=True, cameraId="camera1"),                   # no profile: command exactly as before
    dict(base, setupId=6, analyse=True, pitchMarks=marks, analysisStatus="running", analysisJobId=None,
         **{"pitch_marks": None}),                                             # pitchMarks key wins over snake case
    dict(base, setupId=7, analyse=True, pitchMarks=review, analysisStatus="running", analysisJobId=None),  # review: waits
]
posts = []


def api(method, path, body=None):
    if method == "GET":
        return {"setups": SETUPS}
    posts.append((path, body)); return {"status": "ok"}


K.api = api
K.main()
for path, body in posts:
    b = dict(body or {}); pm = b.pop("pitchModel", None)
    print(path, json.dumps(b)[:300], "| pitchModel", None if pm is None else (pm["calibrationId"], len(pm["grid"]), len(pm["grid"][0])))
for sid in (3, 4, 5):
    p = os.path.join(K.SESSIONS, "kit-setup-%d" % sid, "argv.json")
    if os.path.exists(p):
        a = json.load(open(p))
        print("setup", sid, "autocal --lens:", a[a.index("--lens") + 1] if "--lens" in a else "(not passed: default lens)")
lp = os.path.join(K.SESSIONS, "kit-setup-3", "lens_profile_autocal.json")
if os.path.exists(lp):
    L = json.load(open(lp)); print("autocal lens for cam3 8k:", {k: L[k] for k in ("name", "f", "cy", "ar", "e3")})
