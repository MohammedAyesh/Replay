"""POST /kit/{cam}/pitch-fit end to end through kit_api.py and pc2-calib's pitch_fit.py, on a REAL cam3 still and
real corner dots (read-only; nothing is written outside a temp dir).

    cd /tmp/pc2-vps1 && /opt/replay/venv/bin/python3 tests/live_pitch_fit.py <still.jpg> <dots.json> [onboard dir]

<dots.json>: {"points": {nearLeft, farLeft, farRight, nearRight, halfwayFar?} or [..] in still px, lengthM, widthM,
cameraHeightM|mastHeightM}. The onboard dir (default /tmp/pc2-vps1/onboard) holds pitch_fit.py, onboard_model.py and
lenses/ (its lens dir is used, never /opt/replay/onboard/lenses).
"""
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
still, dots = sys.argv[1], sys.argv[2]
ob = sys.argv[3] if len(sys.argv) > 3 else os.path.join(os.path.dirname(HERE), "onboard")
os.environ["ONBOARD_LENS_DIR"] = os.path.join(ob, "lenses")
import kit_api as ka  # noqa: E402
from fastapi import FastAPI  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

ka._key = lambda: "k"
ka.PITCH_FIT = os.path.join(ob, "pitch_fit.py")
app = FastAPI()
app.include_router(ka.router)
c = TestClient(app)
w, h = [int(v) for v in subprocess.run(["/usr/bin/ffprobe", "-v", "error", "-show_entries", "stream=width,height",
                                        "-of", "csv=p=0", still], capture_output=True, text=True).stdout.split(",")]
d = json.load(open(dots))
order = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]
pts = d["points"] if isinstance(d["points"], list) else [d["points"][k] for k in order if k in d["points"]]
sx, sy = w / d.get("imageWidth", w), h / d.get("imageHeight", h)
base = {"lengthM": d["lengthM"], "widthM": d["widthM"], "mastHeightM": d.get("mastHeightM") or d.get("cameraHeightM"),
        "source": "game"}
print("still %s: %dx%d" % (os.path.basename(still), w, h))
cases = [("full still, 5 dots", dict(base, imageWidth=w, imageHeight=h, points=[{"x": p["x"] * sx, "y": p["y"] * sy} for p in pts])),
         ("full still, 4 corners", dict(base, imageWidth=w, imageHeight=h, points=[{"x": p["x"] * sx, "y": p["y"] * sy} for p in pts[:4]])),
         ("3840 game frame, mode 8k", dict(base, imageWidth=w // 2, imageHeight=h // 2, mode="8k",
                                           points=[{"x": p["x"] * sx / 2, "y": p["y"] * sy / 2} for p in pts])),
         ("full still, far-right dot 150 px off", dict(base, imageWidth=w, imageHeight=h,
                                                     points=[{"x": p["x"] * sx + (150 if i == 2 else 0), "y": p["y"] * sy}
                                                             for i, p in enumerate(pts)]))]
for name, body in cases:
    t = time.time()
    r = c.post("/kit/cam3/pitch-fit", json=body, headers={"x-api-key": "k"})
    j = r.json()
    print("%-36s HTTP %d  %-6s rms %-6s corr %-5s %s x %s m  lens %-26s fixCode %s  grid %s  polylines %s  %.1f s" % (
        name, r.status_code, j.get("verdict"), j.get("rmsPx"), j.get("correctionM"), j.get("lengthM"), j.get("widthM"),
        j.get("lens"), j.get("fixCode"),
        "%dx%d" % (len(j["pitchModel"]["grid"]), len(j["pitchModel"]["grid"][0])) if j.get("pitchModel") else None,
        len(j.get("polylines") or {}), time.time() - t))
    if j.get("fix"):
        print("    fix:", j["fix"])
