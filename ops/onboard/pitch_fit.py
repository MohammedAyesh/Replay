#!/opt/replay/venv/bin/python
"""pitch_fit.py - "Mark the pitch" for Replay Cameras v2: fit a person's corner dots, answer pass / review / fail + one fix.

  pitch_fit.py <req.json> <out.json>          (the vps1 control API's PITCH_MODEL for POST /kit/{cam}/pitch-fit)

req.json:
  points        [{x, y}] x4 or x5 in image px, in this order: near-left, far-left, far-right, near-right corner,
                [far end of the halfway line]  (a dict keyed nearLeft/farLeft/farRight/nearRight/halfwayFar also works)
  imageWidth, imageHeight   the still the dots were placed on (any size with the 32:9 panorama aspect)
  lengthM, widthM, mastHeightM   typed by the person
  cam           optional, "camN": finds /opt/replay/onboard/lenses/<cam>_<mode>.json
  mode          optional, "8k" | "4k". Needed when the picture does not name it (a 3840-wide frame of the game, a
                sub-stream still); a full-size still does (7680 -> 8k, 4096 -> 4k)
  lensProfile   optional path of a lens profile; wins over the look-up by cam/mode. "stock": no profile at all
                (LENS_DUO3, focal fitted), e.g. when the recording mode is unknown

out.json:
  verdict "pass" | "review" | "fail", rmsPx (dots vs the camera model, px of the 3840-wide frame: the same number for
  any still size), fix (one plain-language sentence, null on pass), fixCode + fixPoint (for translated UI strings),
  lengthM, widthM, pitchModel (TrackingPitchModel: calibrationId, fittedAt, calibratedAspectRatio, pitchWidthMetres,
  pitchHeightMetres, grid 65x193 image -> metres), plus lens, mode, correctionM, perPointPx, placement, polylines (the
  fitted pitch lines in the still's px, for drawing over it), warnings.
Exit 0 whenever out.json was written (a "fail" verdict is an answer, not an error); exit 2 on a malformed request.

fixCode (stable; null on pass), fixPoint = the dot's index in the contract order (0 near-left .. 4 far halfway) or null:
  dots_missing            fewer than the four corners
  dot_outside:<i>         dot i is off the picture
  swap_left_right         a left dot is right of its right partner
  swap_near_far           far dots below the near ones, or the fit puts the camera inside the pitch
  crossed                 the four dots make a self-crossing shape (wrong order)
  far_corners_too_close   the two far dots almost on top of each other
  dot_off:<i>             dot i does not line up with the others (it stands out; also a halfway dot outside the far corners)
  size_off                the dots fit another pitch shape: check the typed length and width
  height_off              the dots fit the same shape at another scale: check the typed camera height
  lens_unknown            no lens profile for an 8K picture: the stock (4K-measured) lens was used
  dots_close              review: nothing stands out, place each dot more exactly
  check_dots              fail: nothing stands out, check each dot is on its own corner

The camera model is onboard_model.solve (Duo 3 panorama lens, + the camera's lens profile and, where the profile says
so, the smooth correction from the dots). The thresholds below are derived in
docs/portable-cameras/calibration-2026-12-04.md section 3 from real dots (cam1's setup wizard 27 Nov, cam3's 1 Dec game)
and perturbations of them, scored in metres against trusted pitch maps.
"""
import datetime
import json
import os
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, "/opt/replay/autocal/src")
sys.path.insert(0, HERE)
import onboard_model as M  # noqa: E402
from camera import angles_of, ground  # noqa: E402

AW, AH = M.AW, M.AH
ORDER = ["nearLeft", "farLeft", "farRight", "nearRight", "halfwayFar"]
SAY = {"nearLeft": "near-left corner", "farLeft": "far-left corner", "farRight": "far-right corner",
       "nearRight": "near-right corner", "halfwayFar": "far end of the halfway line"}

# ---- thresholds (3840-frame px and metres; evidence: calibration-2026-12-04.md section 3) ----
# Lens trusted / no profile (no correction): rms of the dots against the camera model.
#   real dots: cam1 wizard 13.8 and 21.4 px, cam3 8K (stock lens) 8.2 and 11.9 px; a 3 m slip of one dot: median 33 px,
#   5 m: 54-55 px. With 4-5 dots a 1-2 m slip often hides in the fit (it moves yaw/zoom instead), so the verdict can only
#   catch gross errors: pass <= 25 passes 75/120 (cam1) and 93/123 (cam3) harmless cases, fail > 40 fails 7/30 and 10/27
#   of the harmful ones and lets none of the clean real sets fail.
RMS_PASS = 25.0
RMS_REVIEW = 40.0
# Lens profile with correction (cam3 8K): the largest correction the dots need, metres; the lens bend alone is 2.3 m on
#   careful dots. pass <= 3.0 m (and rms <= 30 px), review <= 4.0 m: harmless cases 84 pass / 6 review / 0 fail,
#   harmful ones 7 / 3 / 31. A dot more than M.CORR_MAX_PX (60 px) off the lens model skips the correction: fail.
MOVE_PASS = 3.0
MOVE_REVIEW = 4.0
CORR_RMS_PASS = 30.0
STANDOUT = 2.0           # a dot is "the" bad one when its error is this many times the next worst


def points_dict(pts):
    if isinstance(pts, dict):
        return {k: pts[k] for k in ORDER if isinstance(pts.get(k), dict)}
    if not isinstance(pts, list) or len(pts) > 5 or not all(isinstance(p, dict) for p in pts):
        raise ValueError("points must be a list of up to 5 {x, y}: 4 corners (+ the far end of the halfway line)")
    return {ORDER[i]: p for i, p in enumerate(pts)}        # fewer than 4: answered as "dots_missing"


def _cross(a, b, c, d):
    """do segments ab and cd cross (proper intersection)?"""
    def s(p, q, r):
        return np.sign((q["x"] - p["x"]) * (r["y"] - p["y"]) - (q["y"] - p["y"]) * (r["x"] - p["x"]))
    return s(a, b, c) * s(a, b, d) < 0 and s(c, d, a) * s(c, d, b) < 0


def order_problem(d, w0, h0):
    """cheap checks of the dots in the contract's order (near-left, far-left, far-right, near-right [, far halfway])
    before any fitting: the commonest real mistakes are a swapped pair and dots in the wrong order.
    -> (fixCode, point index or None, sentence) or None."""
    nl, fl, fr, nr = (d[k] for k in ORDER[:4])
    near_swapped, far_swapped = nl["x"] >= nr["x"], fl["x"] >= fr["x"]
    if near_swapped or far_swapped:
        return ("swap_left_right", None, "Left and right are swapped: the left dots go on the left end of the pitch "
                                         "as you see it in the picture.")
    if fl["y"] >= nl["y"] - 0.01 * h0 and fr["y"] >= nr["y"] - 0.01 * h0:
        return ("swap_near_far", None, "Near and far are swapped: the far corners are the ones further up the picture.")
    if _cross(nl, fl, fr, nr) or _cross(fl, fr, nr, nl):
        return ("crossed", None, "The dots are in the wrong order: near-left, far-left, far-right, then near-right, "
                                 "going round the pitch.")
    if fl["y"] >= nl["y"] - 0.01 * h0:
        return ("dot_off:1", 1, "The far-left dot is not above the near-left one: put it on the far-left corner.")
    if fr["y"] >= nr["y"] - 0.01 * h0:
        return ("dot_off:2", 2, "The far-right dot is not above the near-right one: put it on the far-right corner.")
    if fr["x"] - fl["x"] < 0.05 * w0:
        return ("far_corners_too_close", None, "The two far dots are almost on top of each other: put one on each far "
                                               "corner, where the far touchline meets each goal line.")
    if "halfwayFar" in d and not (fl["x"] < d["halfwayFar"]["x"] < fr["x"]):
        return ("dot_off:4", 4, "Put the halfway dot where the halfway line meets the far touchline, between the far corners.")
    return None


def build_grid(fit, rows=65, cols=193):
    """the app's TrackingPitchModel grid: image (3840x1080 frame, row-major) -> pitch metres; +-399 outside."""
    gx = np.tile(AW * np.arange(cols) / (cols - 1), rows); gy = np.repeat(AH * np.arange(rows) / (rows - 1), cols)
    X, Y, dz = ground(fit["lens"], fit["R"], fit["C"], gx, gy)
    fwd = fit.get("correction")
    if fwd is not None:                          # same as onboard_fit.py's corrected grid
        okg = np.isfinite(X) & np.isfinite(Y) & (np.asarray(dz) < 0)
        P = np.stack([X, Y], 1); P[okg] = fwd(P[okg])
        P = np.clip(np.nan_to_num(P, nan=399), -399, 399); X, Y = P[:, 0], P[:, 1]
    else:                                        # same as autocal.build_grid
        X = np.clip(X, -399, 399); Y = np.clip(Y, -399, 399)
    return [[{"x": round(float(X[i * cols + j]), 3), "y": round(float(Y[i * cols + j]), 3)} for j in range(cols)]
            for i in range(rows)]


def judge(fit):
    """-> (verdict, worst point, worst px, correction m or None). Pure function of the fit, for the tests."""
    per = fit["perPoint3840"]
    worst = max(per, key=per.get)
    rms = fit["errorPx3840"]
    if fit.get("correction") is not None:
        mv = max(fit["correctionReport"]["movedM"].values())
        if rms <= CORR_RMS_PASS and mv <= MOVE_PASS:
            v = "pass"
        elif mv <= MOVE_REVIEW:
            v = "review"
        else:
            v = "fail"
        return v, worst, per[worst], mv
    if str(fit["correctionReport"].get("status", "")).startswith("skipped"):
        return "fail", worst, per[worst], None       # a dot too far off the lens model to be lens error
    if rms > RMS_REVIEW:
        v = "fail"
    elif rms > RMS_PASS:
        v = "review"
    else:
        v = "pass"
    return v, worst, per[worst], None


def the_fix(fit, mreq, w0, h0, verdict):
    """one sentence: the dot that stands out, else the typed size/height, else a general check."""
    per = fit["perPoint3840"]
    # blame by the dots' px error against the lens model (before any correction): on cam3 the correction's own size is
    # largest at the far-left corner even for careful dots (the lens bend), so it would blame the wrong dot
    s = sorted(per.items(), key=lambda kv: -kv[1])
    (k1, e1), (_, e2) = s[0], s[1]
    if e1 >= STANDOUT * max(e2, 1e-6):
        i = ORDER.index(k1)
        return "dot_off:%d" % i, i, "Move the %s dot: it does not line up with the other dots. Put it exactly where the lines meet." % SAY[k1]
    # nothing stands out: is it the typed numbers? refit with the size free (metres through the typed height)
    try:
        free = dict(mreq); free.pop("lengthM", None); free.pop("widthM", None)
        f2 = M.solve(free, w0, h0)
        if f2["errorPx3840"] < 0.5 * fit["errorPx3840"]:
            H = float(mreq["cameraHeightM"])
            rl, rw = f2["L"] / fit["L"], f2["W"] / fit["W"]
            if max(abs(rl - 1), abs(rw - 1)) > 0.07:
                if abs(rl / rw - 1) > 0.07:     # the shape is off, not just the scale: the typed size
                    return "size_off", None, ("The dots fit a pitch of about %.0f x %.0f m: check the pitch length and "
                                              "width you typed." % (f2["L"], f2["W"]))
                # the same factor both ways: a wrong camera height (or both sides typed wrong by the same factor)
                return "height_off", None, ("The dots fit the camera about %.1f m up (or a pitch of %.0f x %.0f m): check "
                                            "the camera height you typed." % (H / ((rl + rw) / 2), f2["L"], f2["W"]))
    except Exception:  # noqa: BLE001 - the advice is best-effort
        pass
    if fit.get("lensName", "").startswith("LENS_DUO3") and (fit.get("mode") == "8k"):
        return "lens_unknown", None, ("This camera's lens has not been measured for this picture size yet, so the lines "
                                      "may not fit exactly. Check each dot; Replay support can measure the lens.")
    if verdict == "review":
        return "dots_close", None, "Close, but not exact: zoom in and put each dot exactly on its corner."
    return "check_dots", None, "Check that each dot is on its own corner: near-left, far-left, far-right, near-right."


def run(req):
    w0, h0 = int(req["imageWidth"]), int(req["imageHeight"])
    L, W, H = float(req["lengthM"]), float(req["widthM"]), float(req["mastHeightM"])
    if not (15 <= L <= 120 and 10 <= W <= 90 and 1 <= H <= 20 and W < L):
        raise ValueError("length 15-120 m, width 10-90 m (less than the length), mast height 1-20 m")
    d = points_dict(req.get("points"))
    for k, p in d.items():
        if not all(isinstance(p.get(c), (int, float)) and np.isfinite(p[c]) for c in ("x", "y")):
            raise ValueError("point %s needs numeric x and y" % k)
    mode, _ = M.request_mode(req, w0)
    base = {"verdict": "fail", "rmsPx": None, "fix": None, "fixCode": None, "fixPoint": None, "lengthM": L, "widthM": W,
            "pitchModel": None, "mode": mode, "lens": None, "correctionM": None, "perPointPx": None, "placement": None,
            "polylines": None, "warnings": []}
    if len(d) < 4 or any(k not in d for k in ORDER[:4]):
        return dict(base, fixCode="dots_missing", fix="Put all four corner dots on the picture.")
    off = [i for i, k in enumerate(ORDER) if k in d and not M._valid(d[k], w0, h0)]
    if off:
        return dict(base, fixCode="dot_outside:%d" % off[0], fixPoint=off[0],
                    fix="Every dot must be on the picture: drag the %s dot back in." % SAY[ORDER[off[0]]])
    bad = order_problem(d, w0, h0)
    if bad:
        return dict(base, fixCode=bad[0], fixPoint=bad[1], fix=bad[2])
    mreq = {"points": d, "lengthM": L, "widthM": W, "cameraHeightM": H, "cam": req.get("cam"),
            "mode": req.get("mode"), "lensProfile": req.get("lensProfile")}
    if req.get("lensProfile") == "stock":          # no file look-up at all (not even width_<w>.json)
        mreq.update(cam=None, mode=None, lensProfile=None)
        M.LENS_DIR = "/nonexistent/stock-lens"
    fit = M.solve(mreq, w0, h0)
    fit["mode"] = mode
    sx = AW / w0; sy = AH / h0
    fit["perPoint3840"] = {k: round(v * (sx + sy) / 2, 1) for k, v in fit["perPoint"].items()}
    verdict, worst, worst_px, mv = judge(fit)
    warnings = [fit["lensWarning"]] if fit.get("lensWarning") else []
    yaw_, tilt_, roll_ = angles_of(fit["R"])
    behind = float(-fit["C"][1] - fit["W"])
    fix = code = point = None
    if behind < -1:
        verdict, code, fix = "fail", "swap_near_far", "The fit puts the camera inside the pitch: near and far dots may be swapped."
    elif not 2 <= np.degrees(tilt_) <= 60:
        verdict, code, fix = "fail", "check_dots", "Check that each dot is on its own corner: near-left, far-left, far-right, near-right."
    elif verdict != "pass":
        code, point, fix = the_fix(fit, mreq, w0, h0, verdict)
    now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cid = "dots-%s-%s" % (os.path.basename(str(req.get("cam") or "cam")), now.replace(":", "").replace("-", ""))
    pm = {"calibrationId": cid, "fittedAt": now, "calibratedAspectRatio": AW / AH,
          "pitchWidthMetres": round(fit["L"], 3), "pitchHeightMetres": round(fit["W"], 3), "grid": build_grid(fit)}
    return dict(base, verdict=verdict, rmsPx=fit["errorPx3840"], fix=fix, fixCode=code, fixPoint=point,
                lengthM=round(fit["L"], 2), widthM=round(fit["W"], 2), pitchModel=pm if verdict != "fail" else None,
                lens=fit["lensName"], correctionM=None if mv is None else round(mv, 2),
                correction=fit["correctionReport"], perPointPx=fit["perPoint3840"],
                placement={"yawDeg": round(float(np.degrees(yaw_)), 2), "tiltDeg": round(float(np.degrees(tilt_)), 2),
                           "rollDeg": round(float(np.degrees(roll_)), 2), "cameraXM": round(float(fit["C"][0]), 2),
                           "behindNearTouchlineM": round(behind, 2), "heightM": H, "focalScale": round(fit["fs"], 4)},
                polylines=M.polylines(fit, w0, h0), warnings=warnings)


def main(rq, out):
    try:
        req = json.load(open(rq))
        res = run(req)
    except (KeyError, TypeError, ValueError) as e:
        json.dump({"error": "bad request: %s" % e}, open(out, "w"))
        print("pitch_fit: bad request: %s" % e, file=sys.stderr)
        sys.exit(2)
    json.dump(res, open(out, "w"))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2])
