#!/opt/replay/venv/bin/python
"""thresholds.py - where should pass / review / fail sit? (pc2-calib, 2026-12-04; vps1 /tmp/pc2-calib)

Takes real dot sets and misplaces one dot by a known distance ON THE GROUND (0.5-5 m along or across the pitch), or
types a wrong size / height, refits each with pitch_fit's model, and records
  signals the verdict can see:  rms (3840-frame px, before any correction), worst dot px, largest correction (m)
  what it costs:                how far the fitted pitch map moves (m) from the clean dots' map over the visible pitch
                                (cam3 also: against calibration v3, the drag-fixed map)
Dot sets: cam1's two distinct setup-wizard sets (27 Nov, 4096x1152, lens trusted, no profile) and cam3's two 8K sets
(Mohammed m, Claude c) with the cam3 8K profile (correction on) and without (stock lens).
  thresholds.py <out.jsonl>      then  thresholds.py --table <out.jsonl>
"""
import json
import os
import sys
from multiprocessing import Pool

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
import onboard_model as M  # noqa: E402
M.LENS_DIR = "/nonexistent"     # no file look-ups: "stock" means LENS_DUO3 with the focal scale fitted, profiles are passed in
from camera import ground, project  # noqa: E402
from scipy.ndimage import map_coordinates  # noqa: E402

AW, AH = 3840, 1080
D = "/tmp/pc2-calib/data"
V3 = "/tmp/cam3game/calib_cam3_mount_20261201_v3"
P1 = {"lens": {"focalScale": 0.957, "dcyPx": 0.0, "aspectScale": 1.0}, "correction": True}
CORNERS = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]


def sets():
    out = []
    for name in ("cam1_fit-56f5f8a1", "cam1_fit-e1529ad6"):
        r = json.load(open(os.path.join(D, name + ".json")))
        out.append(("cam1:" + name[-8:], {k: r["points"][k] for k in CORNERS}, 4096, 1152, 40.0, 20.0, 2.81, None))
    for n in ("m", "c"):
        r = json.load(open(os.path.join(D, "req_cam3_%s.json" % n)))
        for lens, tag in ((P1, "profile"), (None, "stock")):
            out.append(("cam3%s:%s" % (n, tag), {k: r["points"][k] for k in CORNERS}, 7680, 2160, 39.13, 20.37, 4.0, lens))
    return out


def fit_of(pts, w0, h0, L, W, H, lens):
    req = {"points": pts, "lengthM": L, "widthM": W, "cameraHeightM": H}
    if lens:
        req["lens"] = lens
    f = M.solve(req, w0, h0)
    f["perPoint3840"] = {k: v * (AW / w0 + AH / h0) / 2 for k, v in f["perPoint"].items()}
    return f


def to_ground(f, u, v):
    X, Y, dz = ground(f["lens"], f["R"], f["C"], u, v)
    if f.get("correction") is not None:
        P = f["correction"](np.stack([X, Y], 1)); X, Y = P[:, 0], P[:, 1]
    return X, Y, np.isfinite(X) & np.isfinite(Y) & (np.asarray(dz) < 0)


def pitch_pixels(f, L, W):
    """image px (3840 frame) of a 1 m grid over the pitch as the clean fit sees it, kept where in frame"""
    X, Y = np.meshgrid(np.arange(0, L + 0.01, 1.0), np.arange(0, W + 0.01, 1.0))
    X, Y = X.ravel(), Y.ravel()
    if f.get("correctionInv") is not None:
        G = f["correctionInv"](np.stack([X, Y], 1)); Xg, Yg = G[:, 0], G[:, 1]
    else:
        Xg, Yg = X, Y
    u, v, vis = project(f["lens"], f["R"], f["C"], Xg, Yg)
    k = vis & np.isfinite(u) & np.isfinite(v)
    return u[k], v[k], X[k], Y[k]


V3G = None


def vs_v3(f):
    global V3G
    if V3G is None:
        import cv2
        T = json.load(open(V3 + "/fields/cam3_pitchmodel.json")); g = T["grid"]
        GX = np.array([[c["x"] for c in r] for r in g], float); GY = np.array([[c["y"] for c in r] for r in g], float)
        poly = np.array(json.load(open(V3 + "/out/pitch_poly_cam3.json"))["pitch"], np.float32)
        mask = np.zeros((AH, AW), np.uint8); cv2.fillPoly(mask, [poly.astype(np.int32)], 1)
        vv, uu = np.nonzero(mask[::8, ::8]); uu = uu * 8.0; vv = vv * 8.0
        NY, NX = GX.shape
        V3G = (uu, vv, map_coordinates(GX, [vv / AH * (NY - 1), uu / AW * (NX - 1)], order=1),
               map_coordinates(GY, [vv / AH * (NY - 1), uu / AW * (NX - 1)], order=1))
    uu, vv, tx, ty = V3G
    X, Y, ok = to_ground(f, uu, vv)
    d = np.hypot(X - tx, Y - ty)[ok]
    return [round(float(np.median(d)), 2), round(float(np.percentile(d, 95)), 2), round(float(d.max()), 2)]


def one(job):
    tag, pts, w0, h0, L, W, H, lens, what, k, dx, dy, Ls, Ws, Hs = job
    clean = fit_of(pts, w0, h0, L, W, H, lens)
    p2 = {n: dict(p) for n, p in pts.items()}
    if k:
        # the dot's ground point under the clean fit, moved (dx, dy) m, back into the picture
        sx, sy = AW / w0, AH / h0
        Xc, Yc, _ = to_ground(clean, np.array([pts[k]["x"] * sx]), np.array([pts[k]["y"] * sy]))
        Tx, Ty = Xc + dx, Yc + dy
        if clean.get("correctionInv") is not None:
            G = clean["correctionInv"](np.stack([Tx, Ty], 1)); Tx, Ty = G[:, 0], G[:, 1]
        u, v, _ = project(clean["lens"], clean["R"], clean["C"], Tx, Ty)
        p2[k] = {"x": float(u[0] / sx), "y": float(v[0] / sy)}
    try:
        f = fit_of(p2, w0, h0, L * Ls, W * Ws, H * Hs, lens)
    except Exception as e:  # noqa: BLE001
        return {"set": tag, "what": what, "error": str(e)}
    u, v, X0, Y0 = pitch_pixels(clean, L, W)
    X, Y, ok = to_ground(f, u, v)
    # a wrong typed size rescales the metres by design: compare in units of the typed pitch
    d = np.hypot((X / (L * Ls) - X0 / L) * L, (Y / (W * Ws) - Y0 / W) * W)[ok]
    cr = f.get("correctionReport") or {}
    rec = {"set": tag, "what": what, "rms": round(f["errorPx3840"], 1), "worstPx": round(max(f["perPoint3840"].values()), 1),
           "corrM": round(max(cr["movedM"].values()), 2) if cr.get("movedM") else None, "corrStatus": cr.get("status"),
           "movedM": [round(float(np.median(d)), 2), round(float(np.percentile(d, 95)), 2), round(float(d.max()), 2)],
           "fs": round(f["fs"], 3)}
    if tag.startswith("cam3"):
        rec["vsV3"] = vs_v3(f)
    return rec


def jobs():
    out = []
    only = os.environ.get("ONLY")
    for s in sets():
        if only and only not in s[0]:
            continue
        tag, pts, w0, h0, L, W, H, lens = s
        out.append(s + ("clean", None, 0, 0, 1, 1, 1))
        for k in CORNERS:
            for d in (0.5, 1, 2, 3, 5):
                for axis in ("X", "Y"):
                    for sign in (1, -1):
                        dx, dy = (sign * d, 0) if axis == "X" else (0, sign * d)
                        out.append(s + ("%s %s%+g m" % (k, axis, sign * d), k, dx, dy, 1, 1, 1))
        for nm, ls, ws, hs in (("size +10%", 1.1, 1.1, 1), ("size -10%", 0.9, 0.9, 1), ("length +20%", 1.2, 1, 1),
                               ("height +20%", 1, 1, 1.2), ("height -20%", 1, 1, 0.8), ("height +40%", 1, 1, 1.4)):
            out.append(s + (nm, None, 0, 0, ls, ws, hs))
    return out


def table(path):
    rows = [json.loads(l) for l in open(path)]
    for r in rows:
        if "error" in r:
            print(r); continue
        print("%-22s %-20s rms %6.1f worst %6.1f corr %-5s | map moved med/p95/max %s%s" % (
            r["set"], r["what"], r["rms"], r["worstPx"], r["corrM"], r["movedM"],
            ("  vs v3 " + str(r["vsV3"])) if r.get("vsV3") else ""))


if __name__ == "__main__":
    if sys.argv[1] == "--table":
        table(sys.argv[2])
    else:
        with Pool(4) as p, open(sys.argv[1], "w") as fo:
            for rec in p.imap(one, jobs(), chunksize=4):
                fo.write(json.dumps(rec) + "\n")
