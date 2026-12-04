#!/bin/bash
# setup_data.sh - lay out /tmp/pc2-calib on vps1 for the tests in this folder (reads only outside /tmp/pc2-calib).
# Run from the repo: tar cf - -C ops onboard portable-kit/kit_autocal_worker.py | ssh root@vps1 'mkdir -p /tmp/pc2-calib/stage && tar xf - -C /tmp/pc2-calib/stage'
# then on vps1: bash /tmp/pc2-calib/stage/onboard/tests/setup_data.sh
set -eu
T=/tmp/pc2-calib
mkdir -p $T/live $T/data $T/out
rm -rf $T/onboard && cp -r $T/stage/onboard $T/onboard && cp $T/stage/portable-kit/kit_autocal_worker.py $T/
sed -i 's/\r$//' $T/kit_autocal_worker.py $T/onboard/*.py $T/onboard/tests/*.py $T/onboard/tests/*.sh
cp /opt/replay/onboard/onboard_model.py /opt/replay/onboard/onboard_fit.py $T/live/      # the installed code = "before"
rm -rf $T/live/lenses && cp -r /opt/replay/onboard/lenses $T/live/lenses
cp /tmp/onboard_test/req_cam3_m.json /tmp/onboard_test/req_cam3_c.json /tmp/cam3game/req1.json /tmp/cam3game/req2.json $T/data/
for d in /var/lib/replay-onboard/snaps/cam1/fit-*; do cp $d/request.json $T/data/cam1_$(basename $d).json; done
cp /tmp/cam3game/calib_cam3_mount_20261201_v3/cam3_median.jpg $T/data/cam3_median_v3.jpg
/opt/replay/venv/bin/python - <<'PY'
import json
for n in ("m", "c"):
    d = json.load(open("/tmp/pc2-calib/data/req_cam3_%s.json" % n))
    json.dump({k: {"x": v["x"] / 2, "y": v["y"] / 2} for k, v in d["points"].items()}, open("/tmp/pc2-calib/data/dots3840_cam3_%s.json" % n, "w"))
PY
echo "ready: no_change.sh, eval_cam3.sh, thresholds.py out/x.jsonl, cases_pitch_fit.py $T/onboard, test_worker.py $T/kit_autocal_worker.py $T/onboard"
