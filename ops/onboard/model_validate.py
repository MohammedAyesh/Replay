#!/opt/replay/venv/bin/python
"""model_validate.py - check onboard_model against cam1's autocal job36 calibration (its own measured lens).
Synthetic 'user taps' = the reference projection of the corners + far halfway end, plus tap noise; the halfway LINE
comes from the real detector on a real snapshot. Reports: fitted size vs reference, curve distance vs reference."""
import json
import sys
import time

import cv2
import numpy as np

sys.path.insert(0, "/opt/replay/onboard")
sys.path.insert(0, "/opt/replay/autocal/src")
import onboard_model as M  # noqa: E402
from camera import Lens, project  # noqa: E402

REF = "/opt/replay/autocal/sessions/cam1-job36-v2/pano.json"
pz = json.load(open(REF)); rl = Lens(pz); RR = np.array(pz["R"]); RC = np.array(pz["C"]); RL, RW = pz["PL"], pz["PW"]
w0, h0 = 4096, 1152
s = w0 / 3840.0


def refpx(X, Y):
    x, y, v = project(rl, RR, RC, np.atleast_1d(X), np.atleast_1d(Y))
    return x * s, y * s, v


def taps(noise, rng, with_far=True):
    pts = {}
    for k, (u, v) in M.WORLD.items():
        if k == "halfwayNear" or (k == "halfwayFar" and not with_far):
            continue
        x, y, vis = refpx(u * RL, v * RW)
        pts[k] = {"x": float(x[0] + rng.normal(0, noise)), "y": float(y[0] + rng.normal(0, noise))}
    return pts


def curve_dist(fit):
    """median / p90 px distance between fitted and reference pitch lines (sampled), snapshot px."""
    d = []
    t = np.linspace(0, 1, 120)
    for (X, Y) in ((RL * t, 0 * t), (RL * t, RW + 0 * t), (0 * t, RW * t), (RL + 0 * t, RW * t), (RL / 2 + 0 * t, RW * t)):
        rx, ry, rv = refpx(X, Y)
        # same world line on the fitted model (scaled to the fitted size)
        fx, fy, fv = project(fit["lens"], fit["R"], fit["C"], X / RL * fit["L"], Y / RW * fit["W"])
        ok = rv & fv & np.isfinite(fx) & np.isfinite(rx)
        d += list(np.hypot(fx[ok] * s - rx[ok], fy[ok] * s - ry[ok]))
    d = np.array(d)
    return round(float(np.median(d)), 1), round(float(np.percentile(d, 90)), 1)


def main():
    guide = json.load(open(sys.argv[1]))["halfwayGuide"] if len(sys.argv) > 1 else None
    rng = np.random.default_rng(1)
    for label, H, size, noise, far, use_guide in [
        ("height given, size fitted, taps +-4px, far end + guide", 2.61, False, 4, True, True),
        ("height given, size fitted, taps +-4px, guide only     ", 2.61, False, 4, False, True),
        ("height given, size given,  taps +-4px, guide only     ", 2.61, True, 4, False, True),
        ("no height,    size fitted, taps +-4px, far end + guide", None, False, 4, True, True),
        ("height given, size fitted, taps +-10px, far end + guide", 2.61, False, 10, True, True),
        ("height given, size fitted, taps +-4px, corners only   ", 2.61, False, 4, False, False),
    ]:
        req = {"imageWidth": w0, "imageHeight": h0, "points": taps(noise, rng, far), "cameraHeightM": H}
        if size:
            req["lengthM"], req["widthM"] = RL, RW
        if use_guide and guide:
            req["halfwayLine"] = [{"x": guide["x1"], "y": guide["y1"]}, {"x": guide["x2"], "y": guide["y2"]}]
        t0 = time.time()
        fit = M.solve(req, w0, h0)
        med, p90 = curve_dist(fit)
        print(f"{label}: {time.time()-t0:4.1f}s  size {fit['L']:.2f} x {fit['W']:.2f} (ref {RL:.2f} x {RW:.2f})  "
              f"tapErr {fit['errorPx']:5.1f}px  lineErr {fit['lineErrPx']}  curves vs ref median {med}px p90 {p90}px  fs {fit['fs']:.3f}")


if __name__ == "__main__":
    main()
