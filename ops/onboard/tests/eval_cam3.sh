#!/bin/bash
# eval_cam3.sh - lens-profile candidates for cam3 8K, scored on the 1 Dec game's dots (vps1, /tmp/pc2-calib).
# Dots: m = Mohammed's drag-page placements (2026-12-02) put back into the 8K picture through calibration v3;
#       c = a second, independent set of placements (Claude, same page); req1 = the first by-eye 8K taps (2026-12-02,
#       far-right corner misplaced ~130 px on the 3840 frame) -- the one that gave "84 px RMS".
# Scores (ob_eval.py): rms on the 3840 frame; metres vs v3 (Mohammed's drag fix: biased toward the 0.957 lens it was
# made with); paint px (independent: drawn lines vs paint in the whole-game median); held-out centre circle (never dotted).
set -u
cd /tmp/pc2-calib
export PYTHONDONTWRITEBYTECODE=1
PY=/opt/replay/venv/bin/python
V3=/tmp/cam3game/calib_cam3_mount_20261201_v3
E3="$V3/fields/cam3_pitchmodel.json $V3/out/pitch_poly_cam3.json --median $V3/cam3_median.jpg"
C=out/cands; mkdir -p $C
mk() { echo "{\"lens\": {\"focalScale\": $2, \"dcyPx\": $3, \"aspectScale\": $4}, \"correction\": $5}" > $C/$1.json; }
mk P1_installed 0.957 0.0 1.0 true
mk P2_v1chamfer 1.003 73.8 1.090 true
mk P3_full_H4 0.9612 19.3 1.0284 true
mk P4_focal_H4 0.9294 0.0 1.0 true
OUT=out/eval_cam3.jsonl; : > $OUT
ev() { ONBOARD_LENS_DIR=${LD:-/nonexistent} $PY onboard/tests/ob_eval.py onboard "$@" 2>/dev/null >> $OUT || echo "{\"label\": \"FAILED $*\"}" >> $OUT; }
for r in m c; do
  R=data/req_cam3_$r.json
  ev $R $E3 --label "$r P0 stock lens, focal fitted (today, no profile)"
  for p in P1_installed P2_v1chamfer P3_full_H4 P4_focal_H4; do
    ev $R $E3 --lens $C/$p.json --no-corr --label "$r $p lens only"
    ev $R $E3 --lens $C/$p.json --label "$r $p + correction"
  done
  ev $R $E3 --corners-only --label "$r P0 corners only"
  ev $R $E3 --corners-only --lens $C/P1_installed.json --label "$r P1_installed + correction, corners only"
done
ev data/req1.json $E3 --free-size --label "req1 P0 size free (the 84 px case)"
$PY -c "
import json; d=json.load(open('data/req1.json')); d.update(lengthM=39.13, widthM=20.37); json.dump(d, open('data/req1_sized.json','w'))"
ev data/req1_sized.json $E3 --label "req1 P0 size given"
ev data/req1_sized.json $E3 --lens $C/P1_installed.json --label "req1 P1_installed + correction, size given"
ev data/req1_sized.json $E3 --lens $C/P2_v1chamfer.json --label "req1 P2_v1chamfer + correction, size given"
for s in 1 2 3 4; do
  ev data/req_cam3_m.json $E3 --noise 5 --seed $s --label "m+noise5 s$s P0"
  ev data/req_cam3_m.json $E3 --noise 5 --seed $s --lens $C/P1_installed.json --label "m+noise5 s$s P1 + corr"
  ev data/req_cam3_m.json $E3 --noise 5 --seed $s --lens $C/P2_v1chamfer.json --label "m+noise5 s$s P2 + corr"
  ev data/req_cam3_m.json $E3 --noise 5 --seed $s --lens $C/P3_full_H4.json --label "m+noise5 s$s P3 + corr"
done
$PY - <<'PY'
import json
for l in open("out/eval_cam3.jsonl"):
    d = json.loads(l)
    if "errorPx" not in d:
        print(d["label"]); continue
    m = d.get("metresOff") or {}; p = d.get("paint") or {}; c = d.get("circle") or {}; cr = d.get("correctionReport") or {}
    mv = max((cr.get("movedM") or {"-": 0}).values())
    print("%-52s rms3840 %6.1f fs %.3f size %-14s | vs v3 med/p95/max %4.2f/%4.2f/%4.2f | paint %4.1f | circle off %-13s r %4.2f round %.2f | corr %4.2f" % (
        d["label"][:52], d["errorPx3840"] or -1, d["fs"], d["size"], m.get("median", -1), m.get("p95", -1), m.get("max", -1),
        p.get("medianPx", -1), c.get("centreOffM"), c.get("radiusM", -1), c.get("roundness", -1), mv))
PY
