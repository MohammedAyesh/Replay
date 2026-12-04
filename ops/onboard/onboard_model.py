#!/opt/replay/venv/bin/python
"""onboard_model.py - the pitch model for the setup wizard, fitted with the Duo 3 panorama lens (2026-11-27).

Why: the wizard used to join the tapped corners with straight lines. The Duo 3 picture is a 32:9 fisheye panorama,
so every pitch line is a curve, and the camera hangs above the halfway line, so the halfway line's near end is
under the camera (usually not in the picture). This module fits the camera to what the user can actually see and
returns the pitch lines as the lens draws them.

Inputs (snapshot pixels, any size with the 32:9 panorama aspect):
  points: nearLeft, nearRight, farRight, farLeft (required), halfwayFar (optional: where the halfway line meets
          the far touchline), halfwayNear (optional, only if it is really on the near touchline)
  halfwayLine: optional list of >= 2 points anywhere ON the halfway line (e.g. the detected guide's ends). Used as a
          LINE: every one of its pixels must map to X = L/2. This is what pins the camera's position along the pitch.
  lengthM, widthM: optional. Missing -> fitted (needs the camera height for metres; else only the shape).
  cameraHeightM: optional. Missing -> 1.0, i.e. the fitted pitch is in units of camera height (shape is still right).
Unknowns: yaw, tilt, roll, camX, camY(behind far touchline), [L, W], focal scale (0.9-1.1: units differ).
Pitch convention (autocal): X along the length from the left goal line, Y across, far touchline Y=0, near Y=W.

CLI: onboard_model.py <request.json> <out.json>   (out: fit + polylines in snapshot pixels)

2026-12-02 (test copy, cam3game/onboard_test; NOT installed):
  * Lens profile per camera: <LENS_DIR>/<cam>.json (or req["lens"], or width_<picture width>.json for callers that do
    not name the camera) holds the lens adjustment measured for that camera in its recording mode ({"lens": {"focalScale", "dcyPx", "aspectScale"}, "mainWidth": 7680}). With a
    profile the lens is held at it instead of the focal scale being fitted 0.9-1.1. If the request says the camera
    records at another main width than the profile's, the profile is not used and a warning says so. No profile:
    behaviour is exactly as before.
  * centreSpot is an accepted point (L/2, W/2).
  * Smooth correction (only for cameras whose lens profile says "correction": true, or when the request asks):
    after the camera fit, the ground under each dotted point is moved exactly onto its pitch point by a smooth map (bilinear + one term per extra point: far halfway end, centre spot), so whatever the lens
    model still gets wrong is corrected from the person's own dots (cam3game/anchor_fix.py, proved on cam3 by
    Mohammed's drag fix). The fit's own error (errorPx, perPoint) is reported BEFORE the correction, so a mis-tapped
    point is still flagged; the correction is skipped when any point is more than CORR_MAX_PX off (a mistake, not
    lens error). errorPx3840 gives the error on the 3840-px frame, the same for any snapshot size.
  (INSTALLED 2026-12-02 18:08Z as /opt/replay/onboard/onboard_model.py, md5 dfc55b45...)

2026-12-04 (pc2-calib, Replay Cameras v2; repo copy ops/onboard/onboard_model.py):
  * Lens profile per camera AND recording mode: <LENS_DIR>/<cam>_<mode>.json, mode "8k" (7680x2160 main stream) or
    "4k" (4096x1152). The mode comes from req["mode"] or, failing that, from the picture's width (7680 -> 8k,
    4096 -> 4k). A picture 3840 wide (a frame of the game from Bunny) or a sub-stream still does not name its mode:
    the caller must pass "mode". req["lensProfile"] (a path) names the file directly.
    Look-up order: req["lens"] (dict), req["lensProfile"], <cam>_<mode>.json, <cam>.json, width_<picture width>.json,
    and width_<mode's width>.json when the mode was given explicitly. A profile whose "mode" or "mainWidth" disagrees
    with the request's is not used (warning). Requests that name no mode and no lensProfile resolve exactly as before
    (cam1 production: no file matches, LENS_DUO3 with the focal scale fitted 0.9-1.1).
"""
import json
import os
import sys

import numpy as np
from scipy.optimize import least_squares

sys.path.insert(0, "/opt/replay/autocal/src")
from camera import LENS_DUO3, Lens, make_R, angles_of, project, ground  # noqa: E402

AW, AH = 3840, 1080
WORLD = {"nearLeft": (0, 1), "nearRight": (1, 1), "farRight": (1, 0), "farLeft": (0, 0),
         "halfwayFar": (0.5, 0), "halfwayNear": (0.5, 1), "centreSpot": (0.5, 0.5)}      # in units of (L, W)
LENS_DIR = os.environ.get("ONBOARD_LENS_DIR", "/opt/replay/onboard/lenses")
CORR_MAX_PX = 60.0          # on the 3840 frame: a point further off than this is a mis-tap, not lens error


def lens_fs(fs, prof=None):
    LP = dict(LENS_DUO3)
    LP["f"] = LENS_DUO3["f"] * fs
    if prof:
        LP["cy"] = LENS_DUO3["cy"] + float(prof.get("dcyPx", 0.0))
        LP["ar"] = LENS_DUO3["ar"] * float(prof.get("aspectScale", 1.0))
    return Lens(LP)


MODE_OF_WIDTH = {7680: "8k", 4096: "4k"}          # full-size main-stream stills name their recording mode
WIDTH_OF_MODE = {m: w for w, m in MODE_OF_WIDTH.items()}


def mode_of(width):
    try:
        return MODE_OF_WIDTH.get(int(width))
    except (TypeError, ValueError):
        return None


def request_mode(req, w0=None):
    """-> (mode or None, explicit?). req["mode"] wins; else a full-size still's width."""
    m = str(req.get("mode") or "").lower()
    if m in WIDTH_OF_MODE:
        return m, True
    return mode_of(w0), False


def lens_profile(req, w0=None):
    """-> (profile dict or None, where it came from, warning or None). Looked up: req["lens"], req["lensProfile"],
    <cam>_<mode>.json, <cam>.json, width_<picture width>.json (and width_<mode's width>.json when the request names its
    mode): the lens belongs to the camera and its recording mode, and a full-size still's width names the mode
    (7680 = Duo 3 in 8K mode), so callers that do not say which camera still get it."""
    src, P, warn = None, None, None
    mode, explicit = request_mode(req, w0)
    if isinstance(req.get("lens"), dict):
        P, src = req["lens"], "request"
    else:
        paths = []
        lp = req.get("lensProfile")
        if lp:
            if os.path.isfile(str(lp)):
                paths.append(str(lp))
            else:
                warn = "lens profile %s not found: looked for the camera's own" % lp
        cam = os.path.basename(str(req["cam"])) if req.get("cam") else None
        if cam and mode:
            paths.append(os.path.join(LENS_DIR, "%s_%s.json" % (cam, mode)))
        if cam:
            paths.append(os.path.join(LENS_DIR, "%s.json" % cam))
        widths = [int(w0)] if w0 else []
        if explicit and WIDTH_OF_MODE[mode] not in widths:
            widths.append(WIDTH_OF_MODE[mode])
        paths += [os.path.join(LENS_DIR, "width_%d.json" % w) for w in widths]
        for f in paths:
            if os.path.exists(f):
                P, src = json.load(open(f)), f
                break
    if P is None:
        return None, None, warn
    prof = dict(P.get("lens", P))
    prof["correction"] = bool(P.get("correction", prof.get("correction", False)))
    if "focalScale" not in prof:
        return None, None, "lens profile %s has no focalScale: ignored" % src
    mw, pw = req.get("mainWidth"), P.get("mainWidth")
    if mw and pw and int(mw) != int(pw):
        return None, None, "the camera records at %s px wide but its lens profile was measured at %s: profile not used" % (mw, pw)
    pm = str(P.get("mode") or "").lower()
    if explicit and pm and pm != mode:
        return None, None, "the camera records in %s mode but lens profile %s was measured in %s: profile not used" % (
            mode, os.path.basename(str(src)), pm)
    return prof, src, warn


def _basis(P, L, W, names):
    x = P[:, 0] / L * 2 - 1; y = P[:, 1] / W * 2 - 1
    cols = [np.ones_like(x), x, y, x * y]
    if "halfwayFar" in names:
        cols.append(x * x * (1 - y) / 2)            # bend of the far side, fading to nothing at the near touchline
    if "centreSpot" in names:
        cols.append((1 - x * x) * (1 - y * y))      # bulge in the middle, zero on every side
    if "halfwayNear" in names:
        cols.append(x * x * (1 + y) / 2)
    return np.stack(cols, 1)


def smooth_correction(lens, R, C, L, W, ip, names):
    """ground under the dotted pixels -> exactly their pitch points. Returns (fwd, inv, moved metres per point)."""
    Gx, Gy, dz = ground(lens, R, C, ip[:, 0], ip[:, 1])
    Gp = np.stack([Gx, Gy], 1)
    if not (np.isfinite(Gp).all() and (np.asarray(dz) < 0).all()):
        return None
    Tp = np.array([WORLD[k] for k in names], float) * [L, W]
    B = _basis(Gp, L, W, names); k = B.shape[1]; lam = 1e-3
    # a small ridge toward the identity map (X = L/2 + L/2 x, Y = W/2 + W/2 y in the basis) keeps it well posed
    id_x = np.r_[L / 2, L / 2, 0.0, np.zeros(k - 3)]; id_y = np.r_[W / 2, 0.0, W / 2, np.zeros(k - 3)]
    A = np.vstack([B, lam * np.eye(k)])
    cx_ = np.linalg.lstsq(A, np.r_[Tp[:, 0], lam * id_x], rcond=None)[0]
    cy_ = np.linalg.lstsq(A, np.r_[Tp[:, 1], lam * id_y], rcond=None)[0]
    fwd = lambda P: (lambda Bq: np.stack([Bq @ cx_, Bq @ cy_], 1))(_basis(np.asarray(P, float), L, W, names))

    def inv(T, it=40):
        G = np.array(T, float)
        for _ in range(it):
            F = fwd(G); e = F - T; h = 1e-3
            Jx = (fwd(G + [h, 0]) - F) / h; Jy = (fwd(G + [0, h]) - F) / h
            det = Jx[:, 0] * Jy[:, 1] - Jy[:, 0] * Jx[:, 1]
            G = G - np.stack([(Jy[:, 1] * e[:, 0] - Jy[:, 0] * e[:, 1]) / det, (-Jx[:, 1] * e[:, 0] + Jx[:, 0] * e[:, 1]) / det], 1)
        return G
    res = np.hypot(*(fwd(Gp) - Tp).T)
    moved = np.hypot(*(Gp - Tp).T)
    return {"fwd": fwd, "inv": inv, "residualM": {n: round(float(r), 3) for n, r in zip(names, res)},
            "movedM": {n: round(float(m), 2) for n, m in zip(names, moved)}}


def _valid(p, w0, h0):
    return p and all(isinstance(p.get(k), (int, float)) and np.isfinite(p[k]) for k in ("x", "y")) \
        and -60 <= p["x"] <= w0 + 60 and -60 <= p["y"] <= h0 + 60


def solve(req, w0, h0):
    sx, sy = AW / w0, AH / h0
    H = float(req.get("cameraHeightM") or 1.0)
    Lg = req.get("lengthM"); Wg = req.get("widthM")
    pts = req.get("points") or {}
    names = [k for k in WORLD if _valid(pts.get(k), w0, h0)]
    if not all(k in names for k in ("nearLeft", "nearRight", "farRight", "farLeft")):
        raise ValueError("all four corners are needed")
    ip = np.array([(pts[k]["x"] * sx, pts[k]["y"] * sy) for k in names], float)
    uv = np.array([WORLD[k] for k in names], float)
    hl = req.get("halfwayLine") or []
    hl = [p for p in hl if _valid(p, w0, h0)]
    line_px = None
    if len(hl) >= 2:
        P = np.array([(p["x"] * sx, p["y"] * sy) for p in hl], float)
        # sample the line between its first and last point (straight in the image: the halfway line passes under
        # the camera, so it is the one pitch line the panorama keeps straight; checked on cam1)
        t = np.linspace(0, 1, 25)[:, None]
        line_px = P[0] + t * (P[-1] - P[0])
    free_LW = Lg is None or Wg is None
    prof, prof_src, prof_warn = lens_profile(req, w0)
    fs_lo, fs_hi = (0.9, 1.1)
    if prof:
        fs_p = float(prof["focalScale"]); fs_lo, fs_hi = fs_p - 1e-4, fs_p + 1e-4
    # parameter vector
    def unpack(q):
        yaw, tilt, roll, cx, cy = q[:5]
        i = 5
        if free_LW:
            L, W = q[5], q[6]; i = 7
        else:
            L, W = float(Lg), float(Wg)
        fs = q[i]
        return yaw, tilt, roll, cx, cy, L, W, fs

    def resid(q):
        yaw, tilt, roll, cx, cy, L, W, fs = unpack(q)
        lz = lens_fs(fs, prof); R = make_R(yaw, tilt, roll); C = np.array([cx, -cy, H])
        x, y, _ = project(lz, R, C, uv[:, 0] * L, uv[:, 1] * W)
        r = [x - ip[:, 0], y - ip[:, 1]]
        if line_px is not None:
            X, Y, dz = ground(lz, R, C, line_px[:, 0], line_px[:, 1])
            Y = np.clip(Y, -W, 2 * W)
            lx, ly, _ = project(lz, R, C, np.full(len(Y), L / 2), Y)
            r += [0.6 * (lx - line_px[:, 0])]            # horizontal miss of the line, px (25 samples, weighted down)
        out = np.concatenate(r)
        return np.nan_to_num(out, nan=3e3, posinf=3e3, neginf=3e3)

    # scale guesses in camera heights when the size is free
    best = None
    L0s = [Lg] if Lg else [H * 10, H * 16, H * 24]
    for L0 in L0s:
        W0 = Wg if Wg else L0 * 0.47
        for tilt in np.radians([12, 20, 30]):
            for back in (0.3, 1.0, 3.0):
                q0 = [0.0, tilt, 0.0, L0 / 2, W0 + back * H] + ([L0, W0] if free_LW else []) + [(fs_lo + fs_hi) / 2]
                lo = [-0.8, np.radians(2), np.radians(-12), -0.5 * L0 * 3, (W0 if not free_LW else 0.0)] \
                    + ([H * 3, H * 1.5] if free_LW else []) + [fs_lo]
                hi = [0.8, np.radians(60), np.radians(12), 1.5 * L0 * 3, 1e3] + ([H * 80, H * 50] if free_LW else []) + [fs_hi]
                q0 = np.clip(q0, np.array(lo) + 1e-6, np.array(hi) - 1e-6)
                try:
                    r = least_squares(resid, q0, bounds=(lo, hi), method="trf", loss="soft_l1", f_scale=8.0, max_nfev=600)
                except Exception:
                    continue
                if best is None or r.cost < best.cost:
                    best = r
    q = best.x
    yaw, tilt, roll, cx, cy, L, W, fs = unpack(q)
    lens = lens_fs(fs, prof); R = make_R(yaw, tilt, roll); C = np.array([cx, -cy, H])
    x, y, _ = project(lens, R, C, uv[:, 0] * L, uv[:, 1] * W)
    per3840 = np.hypot(x - ip[:, 0], y - ip[:, 1])
    per = per3840 / ((sx + sy) / 2)
    line_err = None
    if line_px is not None:
        X, Y, _ = ground(lens, R, C, line_px[:, 0], line_px[:, 1])
        lx, _, _ = project(lens, R, C, np.full(len(Y), L / 2), np.clip(Y, -W, 2 * W))
        line_err = float(np.median(np.abs(lx - line_px[:, 0])) / sx)
    corr, corr_note = None, None
    want = req.get("correction")
    if want is None:                 # per camera: only where the lens profile says the lens model needs it
        want = bool(prof and prof.get("correction"))
    if not want:
        corr_note = "off (request)" if req.get("correction") is False else "off (this camera's lens is trusted)"
    elif per3840.max() > CORR_MAX_PX:
        corr_note = "skipped: a point is %.0f px off on the 3840 frame, which is a misplaced point, not lens error" % per3840.max()
    else:
        corr = smooth_correction(lens, R, C, L, W, ip, names)
        corr_note = "applied" if corr else "skipped: a point is above the horizon"
    return {"lens": lens, "R": R, "C": C, "L": float(L), "W": float(W), "H": H, "fs": float(fs),
            "perPoint": {n: round(float(e), 1) for n, e in zip(names, per)},
            "errorPx": round(float(np.sqrt(np.mean(per ** 2))), 2), "lineErrPx": None if line_err is None else round(line_err, 1),
            "errorPx3840": round(float(np.sqrt(np.mean(per3840 ** 2))), 2),
            "sizeFitted": free_LW, "heightGiven": bool(req.get("cameraHeightM")),
            "lensName": ("profile " + os.path.basename(prof_src)) if prof else "LENS_DUO3 (focal fitted)",
            "lensWarning": prof_warn,
            "correction": corr["fwd"] if corr else None, "correctionInv": corr["inv"] if corr else None,
            "correctionReport": {"status": corr_note, **({"movedM": corr["movedM"], "residualM": corr["residualM"]} if corr else {})}}


def polylines(fit, w0, h0, n=160):
    """pitch lines as the lens draws them, in snapshot px; each line split where it leaves the picture."""
    lens, R, C, L, W = fit["lens"], fit["R"], fit["C"], fit["L"], fit["W"]
    sx, sy = AW / w0, AH / h0
    t = np.linspace(0, 1, n)
    lines = {"farTouchline": (L * t, 0 * t), "nearTouchline": (L * t, W + 0 * t),
             "leftGoalLine": (0 * t, W * t), "rightGoalLine": (L + 0 * t, W * t), "halfwayLine": (L / 2 + 0 * t, W * t)}
    out = {}
    inv = fit.get("correctionInv")
    for name, (X, Y) in lines.items():
        if inv is not None:                       # corrected pitch metres -> the camera model's ground, then draw
            G = inv(np.stack([X, Y], 1)); X, Y = G[:, 0], G[:, 1]
        x, y, vis = project(lens, R, C, X, Y)
        segs, cur = [], []
        for i in range(n):
            ok = vis[i] and np.isfinite(x[i]) and np.isfinite(y[i]) and (not cur or abs(x[i] * 1 - cur[-1][0] * sx) < 600)
            if ok:
                cur.append([round(float(x[i] / sx), 1), round(float(y[i] / sy), 1)])
            elif cur:
                if len(cur) > 1:
                    segs.append(cur)
                cur = []
        if len(cur) > 1:
            segs.append(cur)
        out[name] = segs
    return out


def main(req_path, out_path):
    req = json.load(open(req_path))
    w0, h0 = int(req["imageWidth"]), int(req["imageHeight"])
    fit = solve(req, w0, h0)
    y_, t_, r_ = angles_of(fit["R"])
    warnings = [fit["lensWarning"]] if fit.get("lensWarning") else []
    if fit.get("correction") is not None:
        # corrected (a camera whose lens profile asks for it): the dots land exactly; judge how far they had to be moved
        moved = fit["correctionReport"]["movedM"]
        worst = max(moved, key=moved.get)
        ok = moved[worst] <= 4
        if moved[worst] > 3:
            warnings.append(f"{worst} needed a {moved[worst]:.1f} m correction: check that point.")
    else:
        ok = fit["errorPx"] <= 25
        if fit["errorPx"] > 25:
            warnings.append("The camera model does not fit these points well: check that each corner is on the right corner.")
        for k, e in fit["perPoint"].items():
            if e > 40:
                warnings.append(f"{k} is {e:.0f} px from where the model puts it.")
    if fit["lineErrPx"] is not None and fit["lineErrPx"] > 20:
        warnings.append("The halfway line does not agree with the corners: check the corners.")
    res = {"ok": ok, "errorPx": fit["errorPx"], "perPointErrorPx": fit["perPoint"], "halfwayLineErrorPx": fit["lineErrPx"],
           "warnings": warnings, "imageWidth": w0, "imageHeight": h0,
           "pitch": {"lengthM": round(fit["L"], 2), "widthM": round(fit["W"], 2), "fitted": fit["sizeFitted"],
                     "unit": "m" if fit["heightGiven"] else "camera heights"},
           "placement": {"yawDeg": round(float(np.degrees(y_)), 2), "tiltDeg": round(float(np.degrees(t_)), 2),
                         "rollDeg": round(float(np.degrees(r_)), 2), "cameraXM": round(float(fit["C"][0]), 2),
                         "behindNearTouchlineM": round(float(-fit["C"][1] - fit["W"]), 2), "heightM": fit["H"],
                         "focalScale": round(fit["fs"], 4)},
           "errorPx3840": fit["errorPx3840"], "lens": fit["lensName"], "correction": fit["correctionReport"],
           "polylines": polylines(fit, w0, h0)}
    json.dump(res, open(out_path, "w"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
