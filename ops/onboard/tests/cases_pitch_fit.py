#!/opt/replay/venv/bin/python
"""cases_pitch_fit.py <onboard dir> - pitch_fit.py end to end on real dots and on the mistakes people make (vps1).

Runs pitch_fit.py as the vps1 agent will (a subprocess, req.json -> out.json) and prints one line per case.
"""
import json
import os
import subprocess
import sys

OB = sys.argv[1]
D = "/tmp/pc2-calib/data"
T = "/tmp/pc2-calib/out/cases"
os.makedirs(T, exist_ok=True)
ORDER = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]


def lst(p, n=5):
    return [p[k] for k in ORDER[:n] if k in p]


m = json.load(open(D + "/req_cam3_m.json")); c = json.load(open(D + "/req_cam3_c.json")); r1 = json.load(open(D + "/req1.json"))
k1 = json.load(open(D + "/cam1_fit-e1529ad6.json")); k2 = json.load(open(D + "/cam1_fit-56f5f8a1.json"))
cam3 = dict(imageWidth=7680, imageHeight=2160, lengthM=39.13, widthM=20.37, mastHeightM=4.0, cam="cam3")
cam1 = dict(imageWidth=4096, imageHeight=1152, lengthM=40.0, widthM=20.0, mastHeightM=2.81, cam="cam1")
half = lambda pts: [{"x": p["x"] / 2, "y": p["y"] / 2} for p in pts]
mp = lst(m["points"])
CASES = [
    ("cam3 8K, Mohammed's dots (profile cam3_8k)", dict(cam3, points=mp), None),
    ("cam3 8K, second person's dots", dict(cam3, points=lst(c["points"])), None),
    ("cam3 8K, 4 corners only", dict(cam3, points=mp[:4]), None),
    ("cam3 game frame 3840, mode 8k given", dict(cam3, imageWidth=3840, imageHeight=1080, points=half(mp), mode="8k"), None),
    ("cam3 game frame 3840, no mode (legacy cam3.json)", dict(cam3, imageWidth=3840, imageHeight=1080, points=half(mp)), None),
    ("new cam9 8K, no profile of its own", dict(cam3, cam="cam9", points=mp), None),
    ("new cam9 8K, empty lens dir (stock lens)", dict(cam3, cam="cam9", points=mp), "/nonexistent"),
    ("cam3 8K, first by-eye taps (far-right off)", dict(cam3, points=lst(r1["points"])), None),
    ("cam3 8K, far-left dot 3 m along the line", None, None),
    ("cam3 8K, typed length +20%", dict(cam3, lengthM=39.13 * 1.2, points=mp), None),
    ("cam3 8K, typed height 2.8 m (-30%)", dict(cam3, mastHeightM=2.8, points=mp), None),
    ("cam3 8K, left/right swapped", dict(cam3, points=[mp[3], mp[2], mp[1], mp[0], mp[4]]), None),
    ("cam3 8K, near/far swapped", dict(cam3, points=[mp[1], mp[0], mp[3], mp[2]]), None),
    ("cam3 8K, order round the wrong way", dict(cam3, points=[mp[0], mp[3], mp[2], mp[1]]), None),
    ("cam3 8K, three dots", dict(cam3, points=mp[:3]), None),
    ("cam3 8K, one dot off the picture", dict(cam3, points=[mp[0], {"x": -500, "y": 700}, mp[2], mp[3]]), None),
    ("cam1 4K wizard dots e1529ad6", dict(cam1, points=lst(k1["points"])), None),
    ("cam1 4K wizard dots 56f5f8a1", dict(cam1, points=lst(k2["points"])), None),
]
# far-left dot moved 3 m along the far touchline: from the clean fit (pitch metres -> picture through the fit)
sys.path.insert(0, OB)
os.environ.setdefault("ONBOARD_LENS_DIR", OB + "/lenses")
import onboard_model as M  # noqa: E402
from camera import project  # noqa: E402
M.LENS_DIR = os.environ["ONBOARD_LENS_DIR"]
f = M.solve({"points": {k: mp[i] for i, k in enumerate(ORDER)}, "lengthM": 39.13, "widthM": 20.37, "cameraHeightM": 4.0,
             "cam": "cam3"}, 7680, 2160)
G = f["correctionInv"](__import__("numpy").array([[3.0, 0.0]]))
u, v, _ = project(f["lens"], f["R"], f["C"], G[:, 0], G[:, 1])
CASES[8] = (CASES[8][0], dict(cam3, points=[mp[0], {"x": float(u[0]) * 2, "y": float(v[0]) * 2}] + mp[2:]), None)

for name, req, lensdir in CASES:
    n = "".join(ch if ch.isalnum() else "_" for ch in name)[:40]
    rq, ro = os.path.join(T, n + ".req.json"), os.path.join(T, n + ".out.json")
    json.dump(req, open(rq, "w"))
    env = dict(os.environ, ONBOARD_LENS_DIR=lensdir or OB + "/lenses", PYTHONDONTWRITEBYTECODE="1", PYTHONWARNINGS="ignore")
    p = subprocess.run(["/opt/replay/venv/bin/python", OB + "/pitch_fit.py", rq, ro], capture_output=True, text=True, env=env)
    o = json.load(open(ro))
    if "error" in o:
        print("%-46s exit %d %s" % (name, p.returncode, o["error"])); continue
    pm = o.get("pitchModel")
    print("%-46s %-6s rms %-6s corr %-5s %5.1f x %4.1f m  lens %-28s fixCode %-22s %s%s" % (
        name, o["verdict"], o["rmsPx"], o["correctionM"], o["lengthM"], o["widthM"], (o["lens"] or "-")[:28], o["fixCode"],
        o["fix"] or "", "" if not pm else "  [grid %dx%d]" % (len(pm["grid"]), len(pm["grid"][0]))))
