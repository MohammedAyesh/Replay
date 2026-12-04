#!/bin/bash
# Replay Cameras v2 on vps1 (2026-12-04): Replay-link kit cameras (kit_api.py routes, linkpull.py SD pull) and
# pc2-calib's pitch fitter (onboard_model.py with lens profiles per camera and mode, pitch_fit.py,
# make_lens_profile.py, lenses/cam3_8k.json). CHANGES vps1: run only with Mohammed's go-ahead.
#
#   install_link.sh <repo ops dir>     e.g. a copy of the repo's ops/ folder: portable-kit/, vps1-pull/, onboard/
#
# 1. copies the eight files into a staging dir with CR stripped, and refuses unless each has the md5 it was tested with;
# 2. refuses unless the live files it replaces are the exact versions these edits were made on (else merge first);
# 3. backs up every replaced file as *.bak-YYYYMMDD-HHMMSS-link; 4. parse-checks; 5. installs (new inodes: running
# pulls keep the code they started with); 6. restarts replay-control (the onboard files need no restart: every caller
# starts a fresh process) and prints the rollback line. Nothing else: no kits.json, alias, relay, cron or camera change.
# control.py is NOT replaced; the autocal worker (ops/portable-kit/kit_autocal_worker.py) is NOT installed here
# (calibration-2026-12-04.md section 7: it goes with the API that sends analyse/pitchMarks).
set -euo pipefail
OPS="${1:?usage: install_link.sh <repo ops dir>}"
STAMP="$(date -u +%Y%m%d-%H%M%S)-link"
R=/opt/replay
OB=$R/onboard
STAGE="$(mktemp -d /tmp/install-link-XXXXXX)"
mkdir -p "$STAGE/lenses"

# source (in the repo) | staged name | md5 tested (LF)
SRC=(
  "portable-kit/kit_api.py|kit_api.py|996252636a4a375b2536ceffd9cbc8fe"
  "portable-kit/linkpull.py|linkpull.py|63eabba59fd683d9a65d30fa8ad5811f"
  "vps1-pull/sdpull_cli_job.py|sdpull_cli_job.py|c04f6e0f6d7e0b8aa41125093de2c604"
  "vps1-pull/scheduled_pull.py|scheduled_pull.py|808d7801bf4ff2853fdda9680cf9bf30"
  "onboard/onboard_model.py|onboard_model.py|daa453d93c05adcc5146328ff5db1665"
  "onboard/pitch_fit.py|pitch_fit.py|7f4c29c1629ab067e6e52fe3a4136a38"
  "onboard/make_lens_profile.py|make_lens_profile.py|2790a73517071467b5171b4a88b1ced8"
  "onboard/lenses/cam3_8k.json|lenses/cam3_8k.json|27894f9083c0f43b6dc97fa675b97b07"
)
for row in "${SRC[@]}"; do
  IFS='|' read -r src name want <<<"$row"
  [ -f "$OPS/$src" ] || { echo "missing $OPS/$src"; exit 1; }
  tr -d '\r' < "$OPS/$src" > "$STAGE/$name"
  got=$(md5sum "$STAGE/$name" | cut -d' ' -f1)
  [ "$got" = "$want" ] || { echo "$src is not the tested version ($got, want $want)"; exit 1; }
done

# live files these edits were made on
declare -A BASE=(
  [$R/sdpull_cli_job.py]=7b915cf092bba3062b835547f0fb7403
  [$R/scheduled_pull.py]=e8558023f7269df7b3981ba6687ea1a6
  [$R/kit_api.py]=72e1e753e1f1312cf0c03f775b66db40
  [$OB/onboard_model.py]=dfc55b45c6f57907cff4b63bc09a7ad7
)
for f in "${!BASE[@]}"; do
  got=$(md5sum "$f" | cut -d' ' -f1)
  [ "$got" = "${BASE[$f]}" ] || { echo "$f changed since 2026-12-04 ($got): merge before installing"; exit 1; }
done
for f in $R/linkpull.py $OB/pitch_fit.py $OB/make_lens_profile.py $OB/lenses/cam3_8k.json; do
  [ ! -e "$f" ] || { echo "$f already exists: check what is there before installing"; exit 1; }
done
for f in kit_api.py linkpull.py sdpull_cli_job.py scheduled_pull.py onboard_model.py pitch_fit.py make_lens_profile.py; do
  $R/venv/bin/python3 -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$STAGE/$f"
done
$R/venv/bin/python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$STAGE/lenses/cam3_8k.json"

for f in "${!BASE[@]}"; do cp -a "$f" "$f.bak-$STAMP"; done
install -m 0644 "$STAGE/kit_api.py"           $R/kit_api.py
install -m 0644 "$STAGE/linkpull.py"          $R/linkpull.py
install -m 0755 "$STAGE/sdpull_cli_job.py"    $R/sdpull_cli_job.py
install -m 0755 "$STAGE/scheduled_pull.py"    $R/scheduled_pull.py
install -m 0644 "$STAGE/onboard_model.py"     $OB/onboard_model.py
install -m 0755 "$STAGE/pitch_fit.py"         $OB/pitch_fit.py
install -m 0755 "$STAGE/make_lens_profile.py" $OB/make_lens_profile.py
install -m 0644 "$STAGE/lenses/cam3_8k.json"  $OB/lenses/cam3_8k.json
rm -rf "$STAGE"

systemctl restart replay-control
for i in $(seq 1 20); do
  curl -s -o /dev/null http://127.0.0.1:8080/docs && break; sleep 1
done
systemctl is-active replay-control
KEY=$(grep '^CONTROL_KEY=' $R/env | tail -1 | cut -d= -f2-)
curl -s -o /dev/null -w "kit status cam10: %{http_code}\n" -H @<(printf "x-api-key: %s" "$KEY") http://127.0.0.1:8080/kit/cam10/status
echo "backups: $R/{kit_api,sdpull_cli_job,scheduled_pull}.py.bak-$STAMP $OB/onboard_model.py.bak-$STAMP"
echo "rollback: for f in $R/kit_api.py $R/sdpull_cli_job.py $R/scheduled_pull.py $OB/onboard_model.py; do cp -a \$f.bak-$STAMP \$f; done;" \
     "rm -f $R/linkpull.py $OB/pitch_fit.py $OB/make_lens_profile.py $OB/lenses/cam3_8k.json; systemctl restart replay-control"
