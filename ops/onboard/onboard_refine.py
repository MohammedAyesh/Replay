"""onboard_refine.py - fit the Duo 3 camera model to the PAINTED LINES of one still frame.

Given the pitch size and the camera height, search camera yaw/tilt/roll/position (and a small focal
scale) so that the projected touchlines, goal lines and halfway line sit on white paint (chamfer:
distance-transform of the paint mask). Returns the projected corners and halfway ends in snapshot px.
Used by onboard_lines.py when the app sends lengthM/widthM/cameraHeightM. A suggestion only: the
user still confirms the handles.
"""
import numpy as np
import cv2
from scipy.optimize import least_squares
import sys

sys.path.insert(0, "/opt/replay/autocal/src")
from camera import LENS_DUO3, Lens, make_R, project  # noqa: E402

AW, AH = 3840, 1080
CLIP = 40.0


def paint_dt(img_bgr):
    img = cv2.resize(img_bgr, (AW, AH), interpolation=cv2.INTER_AREA)
    g = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    th = cv2.morphologyEx(g, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (21, 21)))
    th[: int(AH * 0.08)] = 0
    lowsat = hsv[..., 1] < 90
    # only paint ON the turf: the largest green region, filled (lines and the circle are holes in it), slightly grown
    green = cv2.inRange(hsv, (28, 30, 20), (95, 255, 255))
    green = cv2.morphologyEx(green, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (31, 31)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(green)
    turf = np.ones((AH, AW), np.uint8)
    if n > 1:
        i = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
        if stats[i, cv2.CC_STAT_AREA] > 0.08 * AW * AH:
            hull = cv2.convexHull(cv2.findNonZero((lab == i).astype(np.uint8)))
            turf = np.zeros((AH, AW), np.uint8); cv2.fillConvexPoly(turf, hull, 1)
            turf = cv2.dilate(turf, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25)))
    sel = lowsat & (turf > 0)
    v = th[sel]
    thr = max(12.0, float(np.percentile(v, 97.0)) * 0.6) if v.size else 20.0
    paint = ((th > thr) & sel).astype(np.uint8)
    paint = cv2.morphologyEx(paint, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    dt = cv2.distanceTransform((1 - paint).astype(np.uint8), cv2.DIST_L2, 5)
    return np.minimum(dt, CLIP).astype(np.float32), paint


def model_points(L, W, step=0.5):
    segs = [((0, 0), (L, 0)), ((0, W), (L, W)), ((0, 0), (0, W)), ((L, 0), (L, W)), ((L / 2, 0), (L / 2, W))]
    X, Y = [], []
    for (x0, y0), (x1, y1) in segs:
        n = max(2, int(np.hypot(x1 - x0, y1 - y0) / step))
        t = np.linspace(0, 1, n)
        X.append(x0 + (x1 - x0) * t); Y.append(y0 + (y1 - y0) * t)
    return np.concatenate(X), np.concatenate(Y)


def sample(dt, x, y):
    ok = np.isfinite(x) & np.isfinite(y) & (x >= 0) & (x < AW - 1) & (y >= 0) & (y < AH - 1)
    out = np.full(x.shape, CLIP, np.float32)
    xi, yi = x[ok], y[ok]
    x0, y0 = np.floor(xi).astype(int), np.floor(yi).astype(int); fx, fy = xi - x0, yi - y0
    out[ok] = (dt[y0, x0] * (1 - fx) * (1 - fy) + dt[y0, x0 + 1] * fx * (1 - fy) + dt[y0 + 1, x0] * (1 - fx) * fy + dt[y0 + 1, x0 + 1] * fx * fy)
    return out, ok


def fit(img_bgr, L, W, Hc, init_corners=None):
    dt, paint = paint_dt(img_bgr)
    MX, MY = model_points(L, W)

    def lens_for(fs):
        LP = dict(LENS_DUO3); LP["f"] = LENS_DUO3["f"] * fs
        return Lens(LP)

    def resid(q):
        lz = lens_for(q[5])
        x, y, vis = project(lz, make_R(q[0], q[1], q[2]), [q[3], -q[4], Hc], MX, MY)
        r, ok = sample(dt, np.asarray(x, float), np.asarray(y, float))
        # points that fall outside the frame are neither rewarded nor punished, but a model mostly
        # outside the frame is: keep at least 40 % of the line points visible
        frac = ok.mean()
        r = np.where(ok, r, 0.0)
        return np.concatenate([r / np.sqrt(max(ok.sum(), 1)), [max(0.0, 0.4 - frac) * 200]])

    lo = [-0.6, np.radians(8), np.radians(-8), 0.1 * L, W - 1.5, 0.92]
    hi = [0.6, np.radians(50), np.radians(8), 0.9 * L, W + 12, 1.08]
    cands = []
    for yaw in np.radians([-20, -10, 0, 10, 20]):
        for tilt in np.radians([10, 16, 22, 30, 40]):
            for cy in (W - 1.0, W + 1, W + 3, W + 7, W + 11):
                for cx in (0.35 * L, 0.5 * L, 0.65 * L):
                    q = np.array([yaw, tilt, 0.0, cx, cy, 1.0])
                    cands.append((float(np.sum(resid(q) ** 2)), q))
    cands.sort(key=lambda c: c[0])
    best = None
    for _, q in cands[:6]:
        r = least_squares(resid, np.clip(q, np.array(lo) + 1e-6, np.array(hi) - 1e-6), bounds=(lo, hi), method="trf",
                          loss="soft_l1", f_scale=3.0, max_nfev=400, diff_step=1e-3)
        if best is None or r.cost < best.cost:
            best = r
    q = best.x
    lz = lens_for(q[5]); R = make_R(q[0], q[1], q[2]); C = [q[3], -q[4], Hc]
    x, y, vis = project(lz, R, C, MX, MY)
    d, ok = sample(dt, np.asarray(x, float), np.asarray(y, float))
    on_paint = float(((d < 4) & ok).sum()) / max(1, ok.sum())
    named = {"nearLeft": (0, W), "nearRight": (L, W), "farRight": (L, 0), "farLeft": (0, 0), "halfwayNear": (L / 2, W), "halfwayFar": (L / 2, 0)}
    pts = {}
    for k, (X, Y) in named.items():
        px, py, v = project(lz, R, C, np.array([X], float), np.array([Y], float))
        pts[k] = (float(px[0]), float(py[0]), bool(v[0]) and np.isfinite(px[0]) and np.isfinite(py[0]))
    return {"points": pts, "onPaint": on_paint, "visibleFrac": float(ok.mean()), "params": q.tolist()}
