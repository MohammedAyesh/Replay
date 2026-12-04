#!/opt/replay/venv/bin/python
"""summ_reports.py <report.json>... - one line per make_lens_profile report."""
import json, sys
for f in sys.argv[1:]:
    d = json.load(open(f)); r = d["result"]; fo = d.get("focalOnly") or {}
    print(f.split("/")[-1], "| lens", r["lens"], "| taps rms", r["tapRmsPx"], r["tapPx"], "| paint med", r.get("paintMedianPx"),
          "| circle r", r["circleRadiusM"], "| tilt", r["placement"]["tiltDeg"], "| onPaint", r.get("perLineOnPaint8px"),
          "| focal-only: taps", fo.get("tapRmsPx"), "paint", fo.get("paintMedianPx"), fo.get("lens"))
