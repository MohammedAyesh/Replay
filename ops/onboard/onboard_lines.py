#!/opt/replay/venv/bin/python
"""onboard_lines.py - suggest the pitch outline on ONE still panorama (no players needed).

Usage: onboard_lines.py <snapshot.jpg> <out.json>

Paint-only, so it is a SUGGESTION the user confirms by dragging handles in the app (autocal's
paint-only path is not reliable enough to trust blind; see autocal/README.md "Known limits").

  1. playing surface = the largest green-ish (or, at night, the largest bright low-saturation)
     region in the lower 85 % of the frame;
  2. paint = white top-hat ridges inside the dilated surface;
  3. segments = probabilistic Hough on the paint, merged;
  4. corners = 4-point approximation of the surface hull, ordered nearLeft, nearRight, farRight, farLeft
     (near = lower in the image);
  5. halfway = the longest steep segment near the middle of the surface, extended to the hull.

All coordinates are returned in the SNAPSHOT's own pixels.
"""
import json
import sys

import cv2
import numpy as np

WORK_W = 2048


def order_quad(pts):
    pts = np.asarray(pts, float)
    c = pts.mean(0)
    near = pts[pts[:, 1] >= np.median(pts[:, 1])]
    far = pts[pts[:, 1] < np.median(pts[:, 1])]
    if len(near) != 2 or len(far) != 2:            # ties: fall back to angle order
        ang = np.arctan2(pts[:, 1] - c[1], pts[:, 0] - c[0])
        pts = pts[np.argsort(ang)]
        near, far = pts[[1, 0]], pts[[2, 3]]
    nl, nr = sorted(near.tolist(), key=lambda p: p[0])
    fl, fr = sorted(far.tolist(), key=lambda p: p[0])
    return [nl, nr, fr, fl]


def surface_mask(img):
    h, w = img.shape[:2]
    hsv = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    green = cv2.inRange(hsv, (28, 35, 25), (95, 255, 255))
    green[: int(h * 0.12)] = 0
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (25, 25))
    green = cv2.morphologyEx(green, cv2.MORPH_CLOSE, k)
    green = cv2.morphologyEx(green, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
    n, lab, stats, _ = cv2.connectedComponentsWithStats(green)
    if n <= 1:
        return None, 0.0
    i = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    m = (lab == i).astype(np.uint8) * 255
    frac = stats[i, cv2.CC_STAT_AREA] / float(h * w)
    return m, frac


def main(src, out):
    img0 = cv2.imread(src)
    if img0 is None:
        raise SystemExit("cannot read snapshot")
    H0, W0 = img0.shape[:2]
    s = WORK_W / float(W0)
    img = cv2.resize(img0, (WORK_W, int(round(H0 * s))), interpolation=cv2.INTER_AREA)
    h, w = img.shape[:2]
    warnings = []
    gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
    mean_luma = float(gray.mean())
    if mean_luma < 25:
        warnings.append("The picture is very dark: turn the floodlights on, or mark the corners by hand.")

    mask, frac = surface_mask(img)
    if mask is None or frac < 0.08:
        pass   # (2026-11-27) no surface warning: the turf outline is no longer used (corners are tapped by the user)
        mask = np.zeros((h, w), np.uint8); mask[int(h * 0.25):] = 255; frac = 0.0

    # paint: white top-hat inside the (dilated) surface
    th = cv2.morphologyEx(gray, cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (15, 15)))
    inside = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (41, 41)))
    th[inside == 0] = 0
    thr = max(18, float(np.percentile(th[inside > 0], 99.0)) * 0.6) if (inside > 0).any() else 30
    paint = (th > thr).astype(np.uint8) * 255
    paint = cv2.morphologyEx(paint, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (2, 2)))
    segs = cv2.HoughLinesP(paint, 1, np.pi / 360, threshold=40, minLineLength=int(w * 0.03), maxLineGap=12)
    segments = []
    if segs is not None:
        for x1, y1, x2, y2 in np.asarray(segs).reshape(-1, 4).astype(float):
            L = float(np.hypot(x2 - x1, y2 - y1))
            segments.append({"x1": x1 / s, "y1": y1 / s, "x2": x2 / s, "y2": y2 / s, "score": round(min(1.0, L / (w * 0.25)), 3)})
    segments.sort(key=lambda d: -d["score"])
    segments = segments[:200]
    for d in segments:
        for k in ("x1", "y1", "x2", "y2"):
            d[k] = round(d[k], 1)

    # corners from the surface hull. DISABLED 2026-11-27: on cage pitches the "green" region includes the fence
    # fabric and the outline is curved (fisheye), so these corners were hundreds of px off in daylight (Mohammed:
    # "the points are wrong"). We return no corners; the app asks the user to tap them (fit 0.2 m with halfway).
    corners = None
    cnts, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if False and cnts and frac >= 0.08:
        hull = cv2.convexHull(max(cnts, key=cv2.contourArea))
        peri = cv2.arcLength(hull, True)
        quad = None
        for eps in np.linspace(0.01, 0.15, 60):
            ap = cv2.approxPolyDP(hull, eps * peri, True)
            if len(ap) == 4:
                quad = ap[:, 0, :].astype(float); break
            if len(ap) < 4:
                break
        if quad is None:
            r = cv2.minAreaRect(hull); quad = cv2.boxPoints(r)
            warnings.append("The outline is a rough box: drag the corners onto the painted corners.")
        quad = np.clip(quad, [0, 0], [w - 1, h - 1])
        corners = [{"x": round(p[0] / s, 1), "y": round(p[1] / s, 1)} for p in order_quad(quad)]

    # halfway GUIDE (2026-11-27): low-saturation white paint only (vests/bibs are saturated), searched in the middle
    # half of the panorama (the camera is mounted facing the halfway line), grouped by the vertical span they cover.
    # Correct on 4 of 5 day/dawn/night frames of cam1 (x within ~8 px of the reference), none on the 5th (no false line).
    # Its far end is NOT returned: finding where it meets the far touchline was unreliable in daylight.
    guide = None
    hsv_g = cv2.cvtColor(img, cv2.COLOR_BGR2HSV)
    v_th = cv2.morphologyEx(hsv_g[:, :, 2], cv2.MORPH_TOPHAT, cv2.getStructuringElement(cv2.MORPH_RECT, (11, 11)))
    wpaint = ((v_th > max(20, float(np.percentile(v_th, 99.3)) * 0.5)) & (hsv_g[:, :, 1] < 70)).astype(np.uint8) * 255
    wpaint[:, : int(w * 0.25)] = 0
    wpaint[:, int(w * 0.75):] = 0
    gs = cv2.HoughLinesP(wpaint, 1, np.pi / 720, threshold=60, minLineLength=int(h * 0.18), maxLineGap=int(h * 0.05))
    gg = {}
    for x1, y1, x2, y2 in (np.asarray(gs).reshape(-1, 4).astype(float) if gs is not None else []):
        if not 75 < abs(np.degrees(np.arctan2(y2 - y1, x2 - x1))) < 105:
            continue
        xm = x1 + (x2 - x1) * ((h * 0.6 - y1) / (y2 - y1))
        gg.setdefault(int(xm // (w * 0.015)), []).append((x1, y1, x2, y2))
    if gg:
        best = max(gg.values(), key=lambda g: np.ptp(np.concatenate([[a[1], a[3]] for a in g])))
        if np.ptp(np.concatenate([[a[1], a[3]] for a in best])) > 0.3 * h:
            P = np.array([[a[0], a[1]] for a in best] + [[a[2], a[3]] for a in best], np.float32)
            gvx, gvy, gx0, gy0 = cv2.fitLine(P, cv2.DIST_HUBER, 0, 0.01, 0.01).ravel()
            ya, yb = 0.15 * h, h - 1.0
            gvx, gvy, gx0, gy0 = map(float, (gvx, gvy, gx0, gy0))
            guide = {"x1": round((gx0 + gvx / gvy * (ya - gy0)) / s, 1), "y1": round(ya / s, 1),
                     "x2": round((gx0 + gvx / gvy * (yb - gy0)) / s, 1), "y2": round(yb / s, 1)}

    # old halfway detector kept for reference, no longer returned (it picked vests and fence posts in daylight)
    halfway = None
    # The halfway line is the steepest long paint line on the turf: group near-vertical segments by where they
    # cross the turf's middle row, take the group with the most length, fit one line, and run it to the turf edge.
    groups = {}
    ys_t = np.where(mask.any(1))[0]
    ymid = float(np.median(ys_t)) if ys_t.size else h / 2
    steep = cv2.HoughLinesP(paint, 1, np.pi / 360, threshold=30, minLineLength=int(h * 0.08), maxLineGap=30)
    steep = np.asarray(steep).reshape(-1, 4).astype(float) if steep is not None else np.zeros((0, 4))
    for x1, y1, x2, y2 in steep:
        ang = abs(np.degrees(np.arctan2(y2 - y1, x2 - x1)))
        if not (65 < ang < 115):
            continue
        xm = x1 + (x2 - x1) * ((ymid - y1) / (y2 - y1)) if y2 != y1 else (x1 + x2) / 2
        key = int(xm // (w * 0.02))
        groups.setdefault(key, []).append((x1, y1, x2, y2))
    if groups and frac >= 0.08:
        segs_h = max(groups.values(), key=lambda g: sum(np.hypot(a[2] - a[0], a[3] - a[1]) for a in g))
        total = sum(np.hypot(a[2] - a[0], a[3] - a[1]) for a in segs_h)
        if total > 0.15 * h:
            P = np.array([[a[0], a[1]] for a in segs_h] + [[a[2], a[3]] for a in segs_h], float)
            vx, vy, x0, y0 = cv2.fitLine(P.astype(np.float32), cv2.DIST_HUBER, 0, 0.01, 0.01).ravel()
            turf_rows = []
            for yy in range(0, h):
                xx = int(round(x0 + vx / vy * (yy - y0))) if abs(vy) > 1e-6 else int(x0)
                if 0 <= xx < w and mask[yy, max(0, xx - 3):xx + 4].any():
                    turf_rows.append((xx, yy))
            if len(turf_rows) > 0.1 * h:
                (fx, fy), (nx, ny) = turf_rows[0], turf_rows[-1]
                halfway = {"near": {"x": round(nx / s, 1), "y": round(ny / s, 1)}, "far": {"x": round(fx / s, 1), "y": round(fy / s, 1)}}
                if ny >= h - 4:
                    halfway["near"] = None
                    warnings.append("The near end of the halfway line is below the picture: leave it out, or drag it onto the near touchline if you can see it.")
                if fy <= 4:
                    halfway["far"] = None

    # confidence: share of the outline that has paint near it, x surface sanity
    conf = 0.0
    if corners:
        poly = np.array([[c["x"] * s, c["y"] * s] for c in corners], np.int32)
        edge = np.zeros_like(paint); cv2.polylines(edge, [poly], True, 255, 9)
        on = float((edge > 0).sum()) or 1.0
        conf = float(((edge > 0) & (cv2.dilate(paint, np.ones((7, 7), np.uint8)) > 0)).sum()) / on
        conf = round(min(1.0, conf * 3.0) * (1.0 if frac > 0.15 else 0.6) * (0.5 if mean_luma < 25 else 1.0), 3)
    halfway = None
    conf = 0.0
    warnings = [x for x in warnings if not x.startswith("The near end")]
    warnings.append("Tap the four pitch corners, then both ends of the halfway line"
                    + (" (the dashed guide shows where we found it)." if guide else "."))
    if guide is None:
        warnings.append("The halfway line was not found automatically: tap its ends by hand.")

    json.dump({"imageWidth": W0, "imageHeight": H0, "segments": segments, "corners": corners, "halfway": halfway,
               "halfwayGuide": guide, "confidence": conf, "warnings": warnings, "meanLuma": round(mean_luma, 1)}, open(out, "w"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
