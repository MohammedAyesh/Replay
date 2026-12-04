#!/opt/replay/venv/bin/python
"""make_lens_profile.py - measure one camera's lens profile for "Mark the pitch" (Replay Cameras v2, 2026-12-04).

The pitch model (onboard_model.py) uses the Duo 3 panorama lens measured on cam1's 4K stream (camera.py LENS_DUO3).
Other units and the 8K stitch draw the pitch a little differently. A lens profile holds three adjustments to that lens,
in the 3840x1080 analysis frame:
  focalScale    zoom (LENS_DUO3 f x focalScale)
  dcyPx         vertical centre shift, px
  aspectScale   vertical / horizontal pixel scale
plus "correction": whether the dots' smooth correction is applied for this camera (onboard_model.smooth_correction).
Saved as /opt/replay/onboard/lenses/<cam>_<mode>.json (mode "8k" = 7680x2160 main stream, "4k" = 4096x1152).

  # from a still of a pitch whose size you know, the camera at a measured height, and the four (or five) dots:
  make_lens_profile.py --cam cam7 --mode 8k --image still.jpg --points dots.json \
                       --length 40 --width 20 --height 4.0 [--fit full|focal] [--no-paint] --out cam7_8k.json
  # from an earlier automatic calibration (cam3game/pitch_calib.py's <cam>_calib.json):
  make_lens_profile.py --cam cam3 --mode 8k --from-calib cam3_calib.json --out cam3_8k.json

dots.json: [{x, y}] near-left, far-left, far-right, near-right [, far halfway end] in the still's px (or the same keyed
nearLeft/farLeft/farRight/nearRight/halfwayFar, or a pitch_fit request with "points"). The still is any 32:9 size.
The fit: camera placement + the lens terms, to the dots (sigma 3 px) AND to the painted lines found in the still
(two-way chamfer to touchlines, goal lines, halfway line and centre circle, as cam3game/pitch_calib.py). The known
size and height pin the metres, which the paint alone cannot (2026-12-02: free-lens fits of one mount ranged
26 x 16 m to 41 x 22 m without them). Writes the profile, <out>.report.json and <out>.jpg (paint magenta, fitted
lines red, dots yellow) to check by eye. Runs on vps1 (/opt/replay/venv, /opt/replay/autocal/src).
"""
import argparse
import datetime
import json
import os
import sys

import cv2
import numpy as np
from scipy.optimize import least_squares
from scipy.spatial import cKDTree

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, "/opt/replay/autocal/src")
sys.path.insert(0, HERE)
from camera import LENS_DUO3, make_R, project  # noqa: E402
from onboard_refine import sample, CLIP  # noqa: E402
import onboard_model as M  # noqa: E402

AW, AH = 3840, 1080
ORDER = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]
TAP_SIGMA = 3.0          # px (3840 frame): a careful dot on a zoomed still
MODE_SIZE = {"8k": (7680, 2160), "4k": (4096, 1152)}


def load_points(path):
    d = json.load(open(path))
    if isinstance(d, dict) and "points" in d:
        d = d["points"]
    if isinstance(d, list):
        d = {ORDER[i]: p for i, p in enumerate(d)}
    return {k: d[k] for k in ORDER if isinstance(d.get(k), dict)}


def paint_turf(img):
    """painted lines on the turf itself (cam3game/pitch_calib.py 2026-12-02, second pass): white top-hat inside the
    largest green region (holes filled, grown 15 px), line-like pieces only. -> (distance transform, paint mask)."""
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    th = cv2.morphologyEx(g, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    green = cv2.inRange(hsv, (28, 30, 20), (95, 255, 255))
    green = cv2.morphologyEx(green, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7)))
    green = cv2.morphologyEx(green, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(green)
    if n <= 1:
        raise SystemExit("no turf found in the still (grey turf? use --no-paint)")
    i = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    turf = (lab == i).astype(np.uint8)
    cs, _ = cv2.findContours(turf, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    turf = np.zeros_like(turf); cv2.drawContours(turf, cs, -1, 1, -1)
    turf = cv2.dilate(turf, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15)))
    sel = (hsv[..., 1] < 90) & (turf > 0)
    v = th[sel]
    thr = max(12.0, float(np.percentile(v, 97.0)) * 0.6) if v.size else 20.0
    paint = cv2.morphologyEx(((th > thr) & sel).astype(np.uint8), cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    n, lab, st, _ = cv2.connectedComponentsWithStats(paint, connectivity=8)
    keep = np.zeros(n, bool)
    keep[1:] = (np.maximum(st[1:, cv2.CC_STAT_WIDTH], st[1:, cv2.CC_STAT_HEIGHT]) >= 40) & (st[1:, cv2.CC_STAT_AREA] >= 60)
    paint = keep[lab].astype(np.uint8)
    dt = cv2.distanceTransform((1 - paint).astype(np.uint8), cv2.DIST_L2, 5)
    return np.minimum(dt, CLIP).astype(np.float32), paint


def model_points(L, W, r, k=1.0):
    """fixed point counts per line (constant-length residual): touchlines, goal lines, halfway, centre circle."""
    X, Y, name = [], [], []
    for nm, ((x0, y0), (x1, y1)), n in (("farTouchline", ((0, 0), (L, 0)), 160), ("nearTouchline", ((0, W), (L, W)), 160),
                                         ("leftGoalLine", ((0, 0), (0, W)), 80), ("rightGoalLine", ((L, 0), (L, W)), 80),
                                         ("halfwayLine", ((L / 2, 0), (L / 2, W)), 80)):
        n = int(n * k); t = np.linspace(0, 1, n)
        X.append(x0 + (x1 - x0) * t); Y.append(y0 + (y1 - y0) * t); name += [nm] * n
    n = int(120 * k); t = np.linspace(0, 2 * np.pi, n, endpoint=False)
    X.append(L / 2 + r * np.cos(t)); Y.append(W / 2 + r * np.sin(t)); name += ["centreCircle"] * n
    return np.concatenate(X), np.concatenate(Y), np.array(name)


def fit_lens(pts, L, W, H, dt=None, paint=None, fit="full", circle_r=None):
    names = list(pts)
    tp = np.array([(pts[k]["x"], pts[k]["y"]) for k in names], float)
    uv = np.array([M.WORLD[k] for k in names], float)
    rng = np.random.default_rng(1)
    pp = None
    if paint is not None:
        py, px = np.nonzero(paint)
        sel = rng.choice(len(px), size=min(2500, len(px)), replace=False) if len(px) else np.zeros(0, int)
        pp = np.stack([px[sel], py[sel]], 1).astype(float)

    def unpack(q):
        yaw, tilt, roll, cx, cyb, fs, dcy, ars, r = q
        if fit == "focal":
            dcy, ars = 0.0, 1.0
        if circle_r:
            r = circle_r
        return yaw, tilt, roll, cx, cyb, fs, dcy, ars, r

    def cam(q):
        yaw, tilt, roll, cx, cyb, fs, dcy, ars, r = unpack(q)
        return M.lens_fs(fs, {"dcyPx": dcy, "aspectScale": ars}), make_R(yaw, tilt, roll), np.array([cx, -(W + cyb), H]), r

    def resid(q):
        lz, R, C, r = cam(q)
        x, y, _ = project(lz, R, C, uv[:, 0] * L, uv[:, 1] * W)
        out = [(x - tp[:, 0]) / TAP_SIGMA, (y - tp[:, 1]) / TAP_SIGMA]
        if dt is not None:
            MX, MY, _ = model_points(L, W, r)
            mx, my, vis = project(lz, R, C, MX, MY)
            d, ok = sample(dt, np.asarray(mx, float), np.asarray(my, float)); ok = ok & vis
            out.append(np.where(ok, d, 0.0) / np.sqrt(max(ok.sum(), 1)))
            rev = np.full(len(pp), CLIP, float)
            Xd, Yd, _ = model_points(L, W, r, k=4.0)
            xd, yd, vd = project(lz, R, C, Xd, Yd)
            m = np.asarray(vd, bool) & np.isfinite(xd) & np.isfinite(yd)
            if m.sum() >= 2 and len(pp):
                rev = np.minimum(cKDTree(np.stack([np.asarray(xd)[m], np.asarray(yd)[m]], 1)).query(pp, k=1)[0], CLIP)
            out.append(rev / np.sqrt(max(len(rev), 1)))
        return np.nan_to_num(np.concatenate(out), nan=3e3, posinf=3e3, neginf=3e3)

    # start from the dots-only fit (focal fitted 0.9-1.1, as the production model does)
    f0 = M.solve({"points": pts, "lengthM": L, "widthM": W, "cameraHeightM": H, "correction": False}, AW, AH)
    from camera import angles_of
    y0, t0, r0 = angles_of(f0["R"])
    base = [y0, t0, r0, float(f0["C"][0]), float(-f0["C"][1] - W), f0["fs"], 0.0, 1.0, circle_r or min(9.15, W * 0.18)]
    lo = [-0.8, np.radians(2), np.radians(-12), -L, -3.0, 0.8, -250.0, 0.8, 1.0]
    hi = [0.8, np.radians(60), np.radians(12), 2 * L, 40.0, 1.2, 250.0, 1.3, 9.5]
    starts = [base]
    if fit == "full":
        for dcy in (-60.0, 60.0):
            for ars in (0.95, 1.08):
                s = list(base); s[6], s[7] = dcy, ars; starts.append(s)
    best = None
    for s in starts:
        s = np.clip(s, np.array(lo) + 1e-6, np.array(hi) - 1e-6)
        r = least_squares(resid, s, bounds=(lo, hi), method="trf", loss="soft_l1", f_scale=3.0, max_nfev=800, diff_step=1e-3)
        if best is None or r.cost < best.cost:
            best = r
    q = best.x
    yaw, tilt, roll, cx, cyb, fs, dcy, ars, r = unpack(q)
    lz, R, C, r = cam(q)
    x, y, _ = project(lz, R, C, uv[:, 0] * L, uv[:, 1] * W)
    per = np.hypot(x - tp[:, 0], y - tp[:, 1])
    rep = {"tapRmsPx": round(float(np.sqrt(np.mean(per ** 2))), 2),
           "tapPx": {n: round(float(e), 1) for n, e in zip(names, per)},
           "lens": {"focalScale": round(float(fs), 4), "dcyPx": round(float(dcy), 1), "aspectScale": round(float(ars), 4)},
           "placement": {"yawDeg": round(float(np.degrees(yaw)), 2), "tiltDeg": round(float(np.degrees(tilt)), 2),
                         "rollDeg": round(float(np.degrees(roll)), 2), "cameraXM": round(float(cx), 2),
                         "behindNearTouchlineM": round(float(cyb), 2)},
           "circleRadiusM": round(float(r), 2), "cost": float(best.cost)}
    if dt is not None:
        MX, MY, nm = model_points(L, W, r, k=2.0)
        mx, my, vis = project(lz, R, C, MX, MY)
        d, ok = sample(dt, np.asarray(mx, float), np.asarray(my, float)); ok = ok & vis
        rep["paintMedianPx"] = round(float(np.median(d[ok])), 2) if ok.any() else None
        rep["perLineOnPaint8px"] = {n: (round(float(((d < 8) & ok & (nm == n)).sum() / max(1, (ok & (nm == n)).sum())), 2)
                                        if (ok & (nm == n)).any() else None) for n in dict.fromkeys(nm)}
    return rep, (lz, R, C, L, W, r)


def overlay(img, cams, pts, paint, out):
    lz, R, C, L, W, r = cams
    ov = img.copy()
    if paint is not None:
        ov[paint > 0] = (255, 0, 255)
    MX, MY, _ = model_points(L, W, r, k=3.0)
    x, y, vis = project(lz, R, C, MX, MY)
    for a, b, v in zip(x, y, vis):
        if v and np.isfinite(a) and np.isfinite(b):
            cv2.circle(ov, (int(a), int(b)), 2, (0, 0, 255), -1)
    for p in pts.values():
        cv2.circle(ov, (int(p["x"]), int(p["y"])), 9, (0, 255, 255), 2)
    cv2.imwrite(out, cv2.resize(ov, (1920, 540), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 85])


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--cam", required=True); ap.add_argument("--mode", required=True, choices=sorted(MODE_SIZE))
    ap.add_argument("--out", required=True)
    ap.add_argument("--image"); ap.add_argument("--points")
    ap.add_argument("--length", type=float); ap.add_argument("--width", type=float); ap.add_argument("--height", type=float)
    ap.add_argument("--fit", choices=("full", "focal"), default="full",
                    help="full: focal, vertical centre and aspect; focal: zoom only (square pixels, stock centre)")
    ap.add_argument("--no-paint", action="store_true", help="dots only (5 dots needed for --fit full; weak, see docs)")
    ap.add_argument("--circle-radius", type=float, help="centre circle radius if known (else fitted)")
    ap.add_argument("--correction", choices=("on", "off"), default="on",
                    help="apply the dots' smooth correction for this camera (default on: see calibration doc section 4)")
    ap.add_argument("--from-calib", help="convert a pitch_calib.py <cam>_calib.json instead of fitting")
    ap.add_argument("--note", default="")
    a = ap.parse_args()
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    w, h = MODE_SIZE[a.mode]
    prof = {"cam": a.cam, "mode": a.mode, "mainWidth": w, "mainHeight": h,
            "base": LENS_DUO3.get("name", "LENS_DUO3"), "frame": [AW, AH], "correction": a.correction == "on",
            "made": now, "by": "ops/onboard/make_lens_profile.py " + " ".join(
                x for i, x in enumerate(sys.argv[1:]) if x != "--note" and (i == 0 or sys.argv[i] != "--note")), "note": a.note}
    if a.from_calib:
        cj = json.load(open(a.from_calib))
        prof["lens"] = {k: cj["lens"][k] for k in ("focalScale", "dcyPx", "aspectScale")}
        prof["measured"] = {"from": os.path.abspath(a.from_calib), "pitch": cj.get("pitch"), "quality": cj.get("quality")}
    else:
        if not (a.image and a.points and a.length and a.width and a.height):
            raise SystemExit("--image, --points, --length, --width and --height are needed (or --from-calib)")
        img0 = cv2.imread(a.image)
        if img0 is None:
            raise SystemExit("cannot read " + a.image)
        h0, w0 = img0.shape[:2]
        if abs(w0 / h0 - AW / AH) > 0.03:
            raise SystemExit("the still is %dx%d, not the 32:9 panorama" % (w0, h0))
        img = cv2.resize(img0, (AW, AH), interpolation=cv2.INTER_AREA)
        raw = load_points(a.points)
        if len(raw) < 4:
            raise SystemExit("four corner dots are needed")
        pts = {k: {"x": p["x"] * AW / w0, "y": p["y"] * AH / h0} for k, p in raw.items()}
        if a.no_paint and a.fit == "full" and len(pts) < 5:
            raise SystemExit("--fit full from dots alone needs the fifth dot (far halfway end); use --fit focal")
        dt = paint = None
        if not a.no_paint:
            dt, paint = paint_turf(img)
        rep, cams = fit_lens(pts, a.length, a.width, a.height, dt, paint, a.fit, a.circle_radius)
        stock, _ = fit_lens(pts, a.length, a.width, a.height, dt, paint, "focal", a.circle_radius) if a.fit == "full" else (rep, None)
        prof["lens"] = rep["lens"]
        prof["measured"] = {"image": os.path.abspath(a.image), "imageSize": [w0, h0], "points": os.path.abspath(a.points),
                            "pitch": {"lengthM": a.length, "widthM": a.width}, "heightM": a.height, "fit": a.fit,
                            "paint": not a.no_paint, "result": rep,
                            "focalOnly": {k: stock.get(k) for k in ("tapRmsPx", "paintMedianPx", "lens")}}
        overlay(img, cams, pts, paint, a.out.rsplit(".", 1)[0] + ".jpg")
        json.dump(prof["measured"], open(a.out.rsplit(".", 1)[0] + ".report.json", "w"), indent=1)
    json.dump(prof, open(a.out, "w"), indent=1)
    print(json.dumps(prof, indent=1))


if __name__ == "__main__":
    main()
