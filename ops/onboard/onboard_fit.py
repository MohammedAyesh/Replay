#!/opt/replay/venv/bin/python
"""onboard_fit.py - camera placement + the app's pitch model from the user's points, using the Duo 3 panorama lens.

Usage: onboard_fit.py <request.json> <snapshot.jpg> <out_dir>
request.json: {points:{nearLeft,nearRight,farRight,farLeft,halfwayFar?,halfwayNear?} (snapshot px),
               halfwayLine?: [{x,y},{x,y}] (any two points ON the halfway line, e.g. the detected guide),
               lengthM, widthM, cameraHeightM (all typed by the user), cam}
Writes <out_dir>/fit.json  {ok, errorPx, warnings, pitchModel, placement, polylines} and <out_dir>/overlay.jpg

2026-11-27 (rev 2): the camera pose comes from onboard_model.solve: field size and camera height are the user's,
the halfway line is used as a LINE (the camera hangs above it, so its near end is usually out of the picture),
focal scale 0.9-1.1. Checked against cam1's autocal calibration: pitch lines within a median 5-8 px (4096-px frame).
If the lens model cannot fit (error > 40 px) a plain homography is used for the grid and the result is flagged.
Pitch convention = autocal: X along the length (0 = left goal line), Y across, far touchline Y = 0, near Y = W.

2026-12-02 (test copy, cam3game/onboard_test; NOT installed): when onboard_model applied the smooth correction (a camera
whose lens profile asks for it), the grid, the overlay and the polylines carry it (method "duo3-lens+correction"), the
homography fallback is not used, and the verdict is judged on the 3840 frame: every point within CORR_MAX_PX of the
lens model (else it is a misplaced point) and no point moved more than 4 m by the correction (pass <= 3 m).
Without a correction: unchanged.
"""
import datetime
import json
import os
import sys

import cv2
import numpy as np

sys.path.insert(0, "/opt/replay/autocal/src")
sys.path.insert(0, "/opt/replay/onboard")
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))     # the onboard_model.py next to this file
from camera import angles_of  # noqa: E402
import autocal  # noqa: E402  (build_grid, draw_overlay)
import onboard_model as M  # noqa: E402

AW, AH = 3840, 1080


def main(req_path, snap, outdir):
    req = json.load(open(req_path))
    os.makedirs(outdir, exist_ok=True)
    L, W, Hc = float(req["lengthM"]), float(req["widthM"]), float(req["cameraHeightM"])
    img = cv2.imread(snap)
    if img is None:
        raise SystemExit("cannot read snapshot")
    h0, w0 = img.shape[:2]
    warnings = []
    if abs(w0 / h0 - AW / AH) > 0.03:
        warnings.append(f"The snapshot is {w0}x{h0}, not the 32:9 panorama the lens model expects.")
    sx, sy = AW / w0, AH / h0
    plate = cv2.resize(img, (AW, AH), interpolation=cv2.INTER_AREA)

    mreq = {"points": req.get("points") or {}, "halfwayLine": req.get("halfwayLine"),
            "lengthM": L, "widthM": W, "cameraHeightM": Hc, "cam": req.get("cam"), "mainWidth": req.get("mainWidth")}
    if "correction" in req:
        mreq["correction"] = req["correction"]
    try:
        fit = M.solve(mreq, w0, h0)
    except ValueError as e:
        raise SystemExit(str(e))
    lens, R, C = fit["lens"], fit["R"], fit["C"]
    err_snap = fit["errorPx"]
    fwd = fit.get("correction")
    if fit.get("lensWarning"):
        warnings.append(fit["lensWarning"])
    method = "duo3-lens"
    if fwd is not None:
        method = "duo3-lens+correction"
        moved = fit["correctionReport"]["movedM"]
        worst = max(moved, key=moved.get)
        if moved[worst] > 3:
            warnings.append(f"{worst} needed a {moved[worst]:.1f} m correction: check that point.")
    elif err_snap > 40:
        method = "homography"
        warnings.append("The camera model did not fit these points well; using a flat approximation. Check the corners.")
    for k, e in fit["perPoint"].items():
        if fwd is None and e > 40:
            warnings.append(f"{k} is {e:.0f} px from where the camera model puts it: check that point.")
    if fit["lineErrPx"] is not None and fit["lineErrPx"] > 20:
        warnings.append("The halfway line does not agree with the corners: check the corners.")
    if not mreq["halfwayLine"] and "halfwayFar" not in fit["perPoint"]:
        warnings.append("Tip: mark where the halfway line meets the far touchline for a more accurate fit.")
    yaw_, tilt_, roll_ = angles_of(R)
    dist_near = -C[1] - W
    if dist_near < -1:
        warnings.append("The fit puts the camera inside the pitch: the near and far corners may be swapped.")
    if not (0 <= np.degrees(tilt_) <= 60):
        warnings.append(f"Unusual camera tilt ({np.degrees(tilt_):.0f} deg): check the corners.")

    if method == "duo3-lens+correction":
        rows, cols = 65, 193
        gx = np.tile(AW * np.arange(cols) / (cols - 1), rows); gy = np.repeat(AH * np.arange(rows) / (rows - 1), cols)
        X, Y, dz = M.ground(lens, R, C, gx, gy)
        okg = np.isfinite(X) & np.isfinite(Y) & (np.asarray(dz) < 0)
        P = np.stack([X, Y], 1); P[okg] = fwd(P[okg])
        P = np.clip(np.nan_to_num(P, nan=399), -399, 399)
        grid = [[{"x": round(float(P[i * cols + j, 0]), 3), "y": round(float(P[i * cols + j, 1]), 3)} for j in range(cols)] for i in range(rows)]
        moved = fit["correctionReport"]["movedM"]
        mv = max(moved.values())
        status = "pass" if mv <= 3 else ("review" if mv <= 4 else "fail")
        img = plate.copy()
        col = {"pass": (80, 220, 80), "review": (0, 200, 255), "fail": (60, 60, 255)}[status]
        for segs in M.polylines(fit, AW, AH, n=240).values():
            for seg in segs:
                cv2.polylines(img, [np.array(seg, np.int32)], False, col, 3, cv2.LINE_AA)
        cv2.putText(img, f"{status}: lens {fit['errorPx3840']:.0f} px, largest correction {mv:.1f} m", (30, 60),
                    cv2.FONT_HERSHEY_SIMPLEX, 1.6, col, 3, cv2.LINE_AA)
        cv2.imwrite(os.path.join(outdir, "overlay.jpg"), img, [cv2.IMWRITE_JPEG_QUALITY, 85])
    elif method == "duo3-lens":
        grid = autocal.build_grid(lens, R, C)
        verdict = {"status": "pass" if err_snap < 8 else ("review" if err_snap < 20 else "fail"),
                   "line": f"error {err_snap:.1f} px   tilt {np.degrees(tilt_):.1f} deg"}
        autocal.draw_overlay(plate, lens, R, C, L, W, min(9.15, W * 0.15), os.path.join(outdir, "overlay.jpg"), verdict)
    else:
        world = {"nearLeft": (0, W), "nearRight": (L, W), "farRight": (L, 0), "farLeft": (0, 0), "halfwayFar": (L / 2, 0)}
        pts = req.get("points") or {}
        ip = np.array([(pts[k]["x"] * sx, pts[k]["y"] * sy) for k in world if k in fit["perPoint"]], np.float32)
        wp = np.array([world[k] for k in world if k in fit["perPoint"]], np.float32)
        Hm, _ = cv2.findHomography(ip, wp, 0)
        rows, cols = 65, 193
        gx = np.tile(AW * np.arange(cols) / (cols - 1), rows); gy = np.repeat(AH * np.arange(rows) / (rows - 1), cols)
        P = cv2.perspectiveTransform(np.stack([gx, gy], 1)[None].astype(np.float32), Hm)[0]
        P = np.clip(np.nan_to_num(P, nan=399), -399, 399)
        grid = [[{"x": round(float(P[i * cols + j, 0]), 3), "y": round(float(P[i * cols + j, 1]), 3)} for j in range(cols)] for i in range(rows)]
        cv2.imwrite(os.path.join(outdir, "overlay.jpg"), plate, [cv2.IMWRITE_JPEG_QUALITY, 85])
    ov = cv2.imread(os.path.join(outdir, "overlay.jpg"))
    cv2.imwrite(os.path.join(outdir, "overlay.jpg"), cv2.resize(ov, (1920, 540), interpolation=cv2.INTER_AREA), [cv2.IMWRITE_JPEG_QUALITY, 82])

    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    pm = {"calibrationId": f"onboard-{req.get('cam', 'cam')}-{now.replace(':', '').replace('-', '')}", "fittedAt": now,
          "calibratedAspectRatio": AW / AH, "pitchWidthMetres": round(L, 3), "pitchHeightMetres": round(W, 3), "grid": grid}
    if method == "duo3-lens+correction":
        ok = max(fit["correctionReport"]["movedM"].values()) <= 4
    else:
        ok = err_snap < 20 and method == "duo3-lens"
    out = {"ok": ok, "errorPx": round(err_snap, 2), "method": method, "warnings": warnings,
           "errorPx3840": fit.get("errorPx3840"), "lens": fit.get("lensName"), "correction": fit.get("correctionReport"),
           "perPointErrorPx": fit["perPoint"], "halfwayLineErrorPx": fit["lineErrPx"],
           "placement": {"yawDeg": round(float(np.degrees(yaw_)), 2), "tiltDeg": round(float(np.degrees(tilt_)), 2), "rollDeg": round(float(np.degrees(roll_)), 2),
                         "cameraXM": round(float(C[0]), 2), "distanceBehindNearTouchlineM": round(float(dist_near), 2), "heightM": Hc,
                         "focalScale": round(fit["fs"], 4)},
          "polylines": M.polylines(fit, w0, h0) if method.startswith("duo3-lens") else None,
          "pitchModel": pm}
    json.dump(out, open(os.path.join(outdir, "fit.json"), "w"))


if __name__ == "__main__":
    main(*sys.argv[1:4])
