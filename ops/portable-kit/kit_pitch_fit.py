#!/opt/replay/venv/bin/python3
"""kit_pitch_fit.py - "Mark the pitch" for Replay Cameras v2 (2026-12-04). Run by kit_api.py POST /kit/{cam}/pitch-fit.

    kit_pitch_fit.py <request.json> <out.json>

request: {cam, imageWidth, imageHeight, points: {nearLeft, farLeft, farRight, nearRight, halfwayFar?} (still px),
          lengthM, widthM, cameraHeightM, mode: "8k"|"4k", mainWidth, lens: <profile dict>|null, lensSource}
out:     {verdict: "pass"|"review"|"fail", rmsPx, fix, fixCode, lengthM, widthM, pitchModel, errorPx3840,
          perPointErrorPx, placement, lens, mode, warnings, polylines}

The fit is the setup wizard's onboard_model.solve (the Duo 3 panorama lens, with this camera's lens profile when
kit_api found one: /opt/replay/onboard/lenses/<cam>_<mode>.json, else the Duo 3 default for the mode). The verdict
follows the Replay Cameras app's "Mark the pitch" checks (replay-cam-veo web/lib/pitch.js, D55) on the 3840-px frame:
dots agree with the lens (RMS <= 0.6% of the width pass, <= 1.5% review), corners inside the picture, far touchline
not against the top edge, level within 2 degrees, lens not stretched to fit the typed size/height. With a lens profile
that asks for the smooth correction, the dots are judged by how far the correction had to move them (<= 3 m pass,
<= 4 m review), as onboard_fit.py does. The first thing to fix is given in plain words.

pitchModel is the app's format (lib/pitchModel.ts): a 65 x 193 grid over the 3840 x 1080 frame of pitch positions in
metres, +-399 outside the pitch, the same grid onboard_fit.py makes.
"""
import datetime
import json
import os
import sys

import numpy as np

ONBOARD = os.environ.get("ONBOARD_DIR", "/opt/replay/onboard")
sys.path.insert(0, "/opt/replay/autocal/src")
sys.path.insert(0, ONBOARD)
import onboard_model as M  # noqa: E402
from camera import angles_of  # noqa: E402

AW, AH = 3840, 1080
ROWS, COLS = 65, 193
FIT_GOOD, FIT_BAD = 0.006, 0.015        # RMS of the dots as a share of the width
EDGE_X, EDGE_Y = 0.012, 0.02
FAR_TOP_Y = 0.08
ROLL_DEG = 2.0
FOCAL_TOL = 0.07
MOVED_PASS_M, MOVED_REVIEW_M = 3.0, 4.0
LABEL = {"nearLeft": "near left corner", "farLeft": "far left corner", "farRight": "far right corner",
         "nearRight": "near right corner", "halfwayFar": "far end of the halfway line"}
RANK = {"pass": 0, "review": 1, "fail": 2}


def judge(req, fit, w0, h0):
    """-> (verdict, fixCode, fix) : the worst check, and the first fix a person would make."""
    pts = req["points"]
    n = {k: (p["x"] / w0, p["y"] / h0) for k, p in pts.items()}
    checks = []          # (status, code, text), in the order a person would fix them

    # dots in the right order: far corners above the near ones, left left of right
    if not (n["farLeft"][0] < n["farRight"][0] and n["nearLeft"][0] < n["nearRight"][0]
            and n["farLeft"][1] < n["nearLeft"][1] and n["farRight"][1] < n["nearRight"][1]):
        checks.append(("fail", "order", "The dots are in the wrong order. Put each one on the corner it names: "
                                        "near left, far left, far right, near right."))
    behind = float(-fit["C"][1] - fit["W"])
    if behind < -1:
        checks.append(("fail", "swapped", "The near and far corners look swapped. Check that the far corners are "
                                          "on the far touchline."))

    # the dots agree with the lens
    if fit.get("correction") is not None:
        moved = fit["correctionReport"]["movedM"]
        worst = max(moved, key=moved.get)
        st = "pass" if moved[worst] <= MOVED_PASS_M else "review" if moved[worst] <= MOVED_REVIEW_M else "fail"
        if st != "pass":
            checks.append((st, "point", "The %s dot doesn't line up with the others: move it exactly onto the "
                                        "%s." % (LABEL.get(worst, worst), LABEL.get(worst, worst))))
    else:
        share = fit["errorPx3840"] / AW
        st = "pass" if share <= FIT_GOOD else "review" if share <= FIT_BAD else "fail"
        if st != "pass":
            per = fit["perPoint"]
            worst = max(per, key=per.get)
            checks.append((st, "point", "The %s dot doesn't line up with the others: move it exactly onto the "
                                        "%s." % (LABEL.get(worst, worst), LABEL.get(worst, worst))))

    # all four corners inside the picture
    for k in ("nearLeft", "farLeft", "farRight", "nearRight"):
        x, y = n[k]
        if x < EDGE_X or x > 1 - EDGE_X or y < EDGE_Y or y > 1 - EDGE_Y:
            checks.append(("review", "corner_cut", "The %s is at the edge of the picture. Turn or move the camera "
                                                   "so the whole pitch is in view." % LABEL[k]))
            break
    # room above the far touchline
    if min(n["farLeft"][1], n["farRight"][1]) < FAR_TOP_Y:
        checks.append(("review", "tilt_down", "The far touchline is too close to the top of the picture. "
                                              "Tilt the camera down a little."))
    # level
    roll = float(np.degrees(angles_of(fit["R"])[2]))
    if abs(roll) > ROLL_DEG:
        checks.append(("review", "level", "The camera is not level (%.1f degrees). Turn it a little %s." % (
            abs(roll), "clockwise" if roll > 0 else "anticlockwise")))
    # the lens had to stretch to make the typed size and height work (only when the focal length was fitted)
    if not req.get("lens") and abs(fit["fs"] - 1) > FOCAL_TOL:
        checks.append(("review", "size", "The pitch size or the mast height doesn't match the picture. "
                                         "Check the length, width and height you typed."))
    if not checks:
        return "pass", None, None
    verdict = max((c[0] for c in checks), key=RANK.get)
    first = next(c for c in checks if c[0] != "pass")
    return verdict, first[1], first[2]


def grid(fit):
    gx = np.tile(AW * np.arange(COLS) / (COLS - 1), ROWS)
    gy = np.repeat(AH * np.arange(ROWS) / (ROWS - 1), COLS)
    X, Y, dz = M.ground(fit["lens"], fit["R"], fit["C"], gx, gy)
    P = np.stack([X, Y], 1)
    if fit.get("correction") is not None:
        ok = np.isfinite(X) & np.isfinite(Y) & (np.asarray(dz) < 0)
        P[ok] = fit["correction"](P[ok])
    P = np.clip(np.nan_to_num(P, nan=399), -399, 399)
    return [[{"x": round(float(P[i * COLS + j, 0]), 3), "y": round(float(P[i * COLS + j, 1]), 3)}
             for j in range(COLS)] for i in range(ROWS)]


def main(req_path, out_path):
    req = json.load(open(req_path))
    w0, h0 = int(req["imageWidth"]), int(req["imageHeight"])
    mreq = {"points": req["points"], "lengthM": float(req["lengthM"]), "widthM": float(req["widthM"]),
            "cameraHeightM": float(req["cameraHeightM"]), "mainWidth": req.get("mainWidth")}
    if req.get("lens"):
        mreq["lens"] = req["lens"]
    warnings = []
    if abs(w0 / h0 - AW / AH) > 0.03:
        warnings.append("The picture is %dx%d, not the 32:9 panorama the lens model expects." % (w0, h0))
    try:
        fit = M.solve(mreq, w0, h0)
    except ValueError as e:
        json.dump({"verdict": "fail", "rmsPx": None, "fix": str(e), "fixCode": "points", "lengthM": mreq["lengthM"],
                   "widthM": mreq["widthM"], "pitchModel": None, "warnings": warnings}, open(out_path, "w"))
        return
    if fit.get("lensWarning"):
        warnings.append(fit["lensWarning"])
    verdict, code, fix = judge(req, fit, w0, h0)
    yaw, tilt, roll = angles_of(fit["R"])
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    model = None
    if verdict != "fail":
        model = {"calibrationId": "dots-%s-%s" % (req.get("cam", "cam"), now.replace(":", "").replace("-", "")),
                 "fittedAt": now, "calibratedAspectRatio": AW / AH, "pitchWidthMetres": round(fit["L"], 3),
                 "pitchHeightMetres": round(fit["W"], 3), "grid": grid(fit)}
    out = {"verdict": verdict, "rmsPx": fit["errorPx"], "fix": fix, "fixCode": code,
           "lengthM": round(fit["L"], 2), "widthM": round(fit["W"], 2), "pitchModel": model,
           "errorPx3840": fit["errorPx3840"], "perPointErrorPx": fit["perPoint"], "mode": req.get("mode"),
           "lens": fit["lensName"], "lensSource": req.get("lensSource"), "correction": fit["correctionReport"],
           "placement": {"yawDeg": round(float(np.degrees(yaw)), 2), "tiltDeg": round(float(np.degrees(tilt)), 2),
                         "rollDeg": round(float(np.degrees(roll)), 2), "cameraXM": round(float(fit["C"][0]), 2),
                         "behindNearTouchlineM": round(float(-fit["C"][1] - fit["W"]), 2), "heightM": fit["H"],
                         "focalScale": round(fit["fs"], 4)},
           "warnings": warnings, "polylines": M.polylines(fit, w0, h0)}
    json.dump(out, open(out_path, "w"))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
