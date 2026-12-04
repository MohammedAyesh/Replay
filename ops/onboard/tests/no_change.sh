#!/bin/bash
# no_change.sh - proof that the pc2-calib onboard code gives the SAME answers as the installed code wherever no new
# lens profile applies (cam1 production, and every caller that names no mode). Runs on vps1 from /tmp/pc2-calib.
#   live/   = copies of /opt/replay/onboard/onboard_{model,fit}.py + lenses/ as installed (md5 dfc55b45 / 5d64d78d)
#   onboard/ = this repo's ops/onboard (new code); its lenses/ adds cam3_8k.json
# Inputs: cam1's real setup-wizard requests of 2026-11-27 (/var/lib/replay-onboard/snaps/cam1/fit-*/request.json, copied
# to data/) on the 10:34 snapshot, and the cam3 8K requests of 2026-12-02 (installed lens dir on both sides).
# Reads only; writes under /tmp/pc2-calib/out/nochange.
set -u
cd /tmp/pc2-calib
export PYTHONDONTWRITEBYTECODE=1
PY=/opt/replay/venv/bin/python
SNAP=/var/lib/replay-onboard/snaps/cam1/20261127T093447Z-539cdd.jpg
O=out/nochange; rm -rf $O; mkdir -p $O
same=0; diff=0
cmp_json() {   # cmp_json a b label  (pitchModel calibrationId/fittedAt carry the clock; everything else must be equal)
  if $PY - "$1" "$2" <<'EOF'
import json, sys
a, b = (json.load(open(f)) for f in sys.argv[1:3])
for d in (a, b):
    pm = d.get("pitchModel") or {}
    pm.pop("calibrationId", None); pm.pop("fittedAt", None)
sys.exit(0 if json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True) else 1)
EOF
  then echo "SAME  $3"; same=$((same+1)); else echo "DIFF  $3"; diff=$((diff+1)); fi
}
for r in data/cam1_fit-*.json; do
  n=$(basename $r .json)
  # onboard_model.py (Mark the pitch preview / Replay Cameras D55): the request as the wizard sent it, 4096x1152 still
  $PY -c "import json,sys; d=json.load(open('$r')); d.update(imageWidth=4096, imageHeight=1152); json.dump(d, open('$O/$n.req.json','w'))"
  ONBOARD_LENS_DIR=/tmp/pc2-calib/live/lenses $PY live/onboard_model.py $O/$n.req.json $O/$n.model.before.json
  ONBOARD_LENS_DIR=/tmp/pc2-calib/onboard/lenses $PY onboard/onboard_model.py $O/$n.req.json $O/$n.model.after.json
  cmp_json $O/$n.model.before.json $O/$n.model.after.json "onboard_model $n (cam1 4096, new lens dir)"
  # onboard_fit.py (Camera setup /onboard/cam1/fit): grid, overlay, verdict
  ONBOARD_LENS_DIR=/tmp/pc2-calib/live/lenses $PY live/onboard_fit.py $r $SNAP $O/$n.fit.before >/dev/null
  ONBOARD_LENS_DIR=/tmp/pc2-calib/onboard/lenses $PY onboard/onboard_fit.py $r $SNAP $O/$n.fit.after >/dev/null
  cmp_json $O/$n.fit.before/fit.json $O/$n.fit.after/fit.json "onboard_fit $n (cam1, new lens dir)"
  if cmp -s $O/$n.fit.before/overlay.jpg $O/$n.fit.after/overlay.jpg; then echo "SAME  overlay $n"; same=$((same+1)); else echo "DIFF  overlay $n"; diff=$((diff+1)); fi
done
# cam3 8K requests through the installed lens dir: unchanged behaviour for callers that name no mode
for r in data/req_cam3_m.json data/req_cam3_c.json data/req1.json; do
  n=$(basename $r .json)
  ONBOARD_LENS_DIR=/tmp/pc2-calib/live/lenses $PY live/onboard_model.py $r $O/$n.model.before.json
  ONBOARD_LENS_DIR=/tmp/pc2-calib/live/lenses $PY onboard/onboard_model.py $r $O/$n.model.after.json
  cmp_json $O/$n.model.before.json $O/$n.model.after.json "onboard_model $n (8K, installed lens dir)"
done
echo "same=$same diff=$diff"
md5sum live/onboard_model.py live/onboard_fit.py onboard/onboard_model.py onboard/onboard_fit.py
