#!/opt/replay/venv/bin/python
"""ob_eval.py - run a copy of the setup backend's fit on a dotted request and measure it (cam3game, 2026-12-02).

  ob_eval.py <onboard_dir> <request.json> <truth_pitchmodel.json|-> <truth_poly.json|-> [--median <picture.jpg>]
             [--free-size] [--corners-only] [--no-corr] [--centre] [--lens <lens.json>] [--label txt]

onboard_dir: a folder holding onboard_model.py (the original copy or the test copy). Three measures:
  metresOff  (needs a trusted grid) the fit's ground metres for every pixel inside the trusted pitch outline against the
             trusted 97x33 grid;
  paint      (needs --median) how far the drawn pitch lines are from the paint found in the picture (pitch_calib.py's
             paint detector), median px on the 3840 frame and share within 6 px - independent of any calibration;
  circle     (needs --median) HELD OUT: paint pixels 1.5-6 m from the centre spot, taken to the ground through the fit,
             a circle and an ellipse fitted to them: centre offset, radius, roundness (minor/major axis). The circle is
             never dotted, so a correction that bends the ground shows up here (the 2026-09 quadratic bow correction on
             cam1 was rejected on exactly this: held-out circle +0.9% -> -22%).
Prints one JSON line.
"""
import json, sys, importlib.util
import numpy as np
import cv2
from scipy.ndimage import map_coordinates

a = sys.argv[1:]
flags = {f for f in ("--free-size", "--corners-only", "--no-corr", "--corr", "--centre", "--turf-from-dots") if f in a}
a = [x for x in a if x not in flags]


def opt(name, default=None):
    global a
    if name in a:
        i = a.index(name); v = a[i + 1]; a = a[:i] + a[i + 2:]; return v
    return default


lensf = opt("--lens"); label = opt("--label", ""); medf = opt("--median")
opt_noise = float(opt("--noise", "0")); seed = opt("--seed", "1"); AW0, AH0 = 3840, 1080
OD, RQ, TPM, TPOLY = a
spec = importlib.util.spec_from_file_location("ob_model_under_test", OD.rstrip("/") + "/onboard_model.py")
M = importlib.util.module_from_spec(spec); spec.loader.exec_module(M)
from camera import ground  # noqa: E402  (path set by the module)

req = json.load(open(RQ))
w0, h0 = int(req["imageWidth"]), int(req["imageHeight"])
mreq = {"points": dict(req["points"]), "lengthM": req["lengthM"], "widthM": req["widthM"], "cameraHeightM": req["cameraHeightM"],
        "halfwayLine": req.get("halfwayLine"), "cam": req.get("cam")}
if "--corners-only" in flags:
    mreq["points"].pop("halfwayFar", None)
if "--free-size" in flags:
    mreq.pop("lengthM"); mreq.pop("widthM")
if "--no-corr" in flags:
    mreq["correction"] = False
if "--centre" in flags and req.get("centreSpot"):
    mreq["points"]["centreSpot"] = req["centreSpot"]
if "--corr" in flags:
    mreq["correction"] = True
if lensf:
    mreq["lens"] = json.load(open(lensf))
noise = opt_noise
if noise:   # tap noise: Gaussian, sigma in px of the 3840 frame, fixed seed
    rng = np.random.default_rng(int(seed))
    for k in sorted(mreq["points"]):
        p = mreq["points"][k]
        mreq["points"][k] = {"x": p["x"] + rng.normal(0, noise) * w0 / AW0, "y": p["y"] + rng.normal(0, noise) * h0 / AH0}
fit = M.solve(mreq, w0, h0)
AW, AH = 3840, 1080
fixfwd = fit.get("correction")


def to_ground(u, v):
    X, Y, dz = ground(fit["lens"], fit["R"], fit["C"], np.asarray(u, float), np.asarray(v, float))
    if fixfwd is not None:
        P = fixfwd(np.stack([X, Y], 1)); X, Y = P[:, 0], P[:, 1]
    return X, Y, np.isfinite(X) & np.isfinite(Y) & (np.asarray(dz) < 0)


metres = None
if TPM != "-":
    T = json.load(open(TPM)); g = T["grid"]; NY, NX = len(g), len(g[0])
    GX = np.array([[c["x"] for c in r] for r in g], float); GY = np.array([[c["y"] for c in r] for r in g], float)
    poly = np.array(json.load(open(TPOLY))["pitch"], np.float32)
    mask = np.zeros((AH, AW), np.uint8); cv2.fillPoly(mask, [poly.astype(np.int32)], 1)
    vv, uu = np.nonzero(mask[::8, ::8]); uu = uu * 8.0; vv = vv * 8.0
    tx = map_coordinates(GX, [vv / AH * (NY - 1), uu / AW * (NX - 1)], order=1)
    ty = map_coordinates(GY, [vv / AH * (NY - 1), uu / AW * (NX - 1)], order=1)
    X, Y, ok = to_ground(uu, vv)
    d = np.hypot(X - tx, Y - ty)[ok]
    metres = {"median": round(float(np.median(d)), 2), "p95": round(float(np.percentile(d, 95)), 2), "max": round(float(d.max()), 2)}

paint_rep = circle = None
if medf:
    img = cv2.resize(cv2.imread(medf), (AW, AH), interpolation=cv2.INTER_AREA)
    g_ = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY); hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    th = cv2.morphologyEx(g_, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    green = cv2.inRange(hsv, (28, 30, 20), (95, 255, 255))
    green = cv2.morphologyEx(green, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    green = cv2.morphologyEx(green, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    n_, lab, st, _ = cv2.connectedComponentsWithStats(green)
    turf = (lab == 1 + int(np.argmax(st[1:, cv2.CC_STAT_AREA]))).astype(np.uint8)
    cs, _ = cv2.findContours(turf, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    turf = np.zeros_like(turf); cv2.drawContours(turf, cs, -1, 1, -1)
    turf = cv2.dilate(turf, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    if "--turf-from-dots" in flags:
        # grey turf (cam1) fails the green test: take the pitch area from the person's dots instead, the same mask for
        # every variant (far corners, near corners, then down to the bottom of the picture: the near side may be cut off)
        pp = req["points"]; sxd, syd = AW / w0, AH / h0
        q = [(pp["farLeft"]["x"] * sxd, pp["farLeft"]["y"] * syd), (pp["farRight"]["x"] * sxd, pp["farRight"]["y"] * syd),
             (pp["nearRight"]["x"] * sxd, pp["nearRight"]["y"] * syd), (AW - 1, AH - 1), (0, AH - 1),
             (pp["nearLeft"]["x"] * sxd, pp["nearLeft"]["y"] * syd)]
        turf = np.zeros((AH, AW), np.uint8); cv2.fillPoly(turf, [np.array(q, np.int32)], 1)
        turf = cv2.dilate(turf, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (41, 41)))
    sel = (hsv[..., 1] < 90) & (turf > 0)
    thr = max(12.0, float(np.percentile(th[sel], 97.0)) * 0.6)
    paint = cv2.morphologyEx(((th > thr) & sel).astype(np.uint8), cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    n_, lab, st, _ = cv2.connectedComponentsWithStats(paint, connectivity=8)
    keep = np.zeros(n_, bool)
    keep[1:] = (np.maximum(st[1:, cv2.CC_STAT_WIDTH], st[1:, cv2.CC_STAT_HEIGHT]) >= 40) & (st[1:, cv2.CC_STAT_AREA] >= 60)
    paint = keep[lab].astype(np.uint8)
    dt = cv2.distanceTransform((1 - paint).astype(np.uint8), cv2.DIST_L2, 5)
    pl = M.polylines(fit, w0, h0, n=400)
    sx_, sy_ = AW / w0, AH / h0
    per_line, alld = {}, []
    for name, segs in pl.items():
        ds = []
        for seg in segs:
            for x_, y_ in seg:
                xi, yi = int(round(x_ * sx_)), int(round(y_ * sy_))
                if 0 <= xi < AW and 0 <= yi < AH and turf[yi, xi]:
                    ds.append(float(dt[yi, xi]))
        if ds:
            per_line[name] = round(float(np.median(ds)), 1)
            alld += ds
    alld = np.array(alld)
    paint_rep = {"medianPx": round(float(np.median(alld)), 1), "within6px": round(float(np.mean(alld <= 6)), 2), "perLine": per_line}
    # held-out centre circle
    py_, px_ = np.nonzero(paint)
    X, Y, ok = to_ground(px_, py_)
    L, W = fit["L"], fit["W"]
    dx, dy = X - L / 2, Y - W / 2
    rr = np.hypot(dx, dy)
    s = ok & (rr > 1.5) & (rr < 6.0) & (np.abs(dx) > 0.4)
    P = np.stack([X[s], Y[s]], 1)
    for _ in range(4):              # Kasa circle fit, dropping far outliers each round
        if len(P) < 30:
            break
        A = np.c_[2 * P, np.ones(len(P))]; b = (P ** 2).sum(1)
        c0, c1, c2 = np.linalg.lstsq(A, b, rcond=None)[0]
        r = float(np.sqrt(c2 + c0 ** 2 + c1 ** 2)); res = np.hypot(P[:, 0] - c0, P[:, 1] - c1) - r
        P = P[np.abs(res) < max(0.25, 2.5 * np.median(np.abs(res)))]
    if len(P) >= 30:
        (ex, ey), (ea, eb), _ = cv2.fitEllipse((P * 100).astype(np.float32))
        circle = {"centreOffM": [round(float(c0 - L / 2), 2), round(float(c1 - W / 2), 2)], "radiusM": round(r, 2),
                  "rmsM": round(float(np.sqrt(np.mean(res[np.abs(res) < 1] ** 2))), 3),
                  "roundness": round(float(min(ea, eb) / max(ea, eb)), 3), "points": int(len(P))}

out = {"label": label, "errorPx": fit["errorPx"], "errorPx3840": fit.get("errorPx3840"), "perPoint": fit["perPoint"],
       "fs": round(fit["fs"], 4), "lens": fit.get("lensName", "LENS_DUO3"), "corrected": fixfwd is not None,
       "size": [round(fit["L"], 2), round(fit["W"], 2)], "sizeFitted": fit["sizeFitted"],
       "metresOff": metres, "paint": paint_rep, "circle": circle, "correctionReport": fit.get("correctionReport")}
print(json.dumps(out))
