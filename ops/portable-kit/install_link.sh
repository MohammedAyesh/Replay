#!/bin/bash
# Replay Cameras v2 on vps1 (2026-12-04): Replay-link kit cameras (kit_api.py routes, linkpull.py SD pull,
# kit_pitch_fit.py). CHANGES vps1: run only with Mohammed's go-ahead.
#
#   install_link.sh <dir>     <dir> holds, with LF line endings (git show / git archive, never a Windows checkout):
#       kit_api.py kit_pitch_fit.py linkpull.py      (ops/portable-kit)
#       sdpull_cli_job.py scheduled_pull.py           (ops/vps1-pull)
#
# 1. refuses unless the live files are the exact versions these edits were made on (md5 below): if vps1 changed
#    since, merge first; 2. backs up every file it replaces as *.bak-YYYYMMDD-HHMMSS-link; 3. parse-checks;
# 4. installs (new inodes: running pulls keep the code they started with); 5. restarts replay-control and checks
# it answers. Nothing else: no kits.json, alias, relay, cron or camera change. control.py is NOT replaced.
set -euo pipefail
SRC="${1:?usage: install_link.sh <dir with the five files>}"
STAMP="$(date -u +%Y%m%d-%H%M%S)-link"
R=/opt/replay
declare -A BASE=(
  [sdpull_cli_job.py]=7b915cf092bba3062b835547f0fb7403
  [scheduled_pull.py]=e8558023f7269df7b3981ba6687ea1a6
  [kit_api.py]=72e1e753e1f1312cf0c03f775b66db40
)
for f in kit_api.py kit_pitch_fit.py linkpull.py sdpull_cli_job.py scheduled_pull.py; do
  [ -f "$SRC/$f" ] || { echo "missing $SRC/$f"; exit 1; }
  if grep -q $'\r' "$SRC/$f"; then echo "$f has CRLF line endings: export it with git show"; exit 1; fi
done
for f in "${!BASE[@]}"; do
  got=$(md5sum "$R/$f" | cut -d' ' -f1)
  [ "$got" = "${BASE[$f]}" ] || { echo "$R/$f changed since 2026-12-04 ($got): merge before installing"; exit 1; }
done
for f in kit_api.py kit_pitch_fit.py linkpull.py sdpull_cli_job.py scheduled_pull.py; do
  $R/venv/bin/python3 -c "import ast,sys; ast.parse(open(sys.argv[1]).read())" "$SRC/$f"
done
for f in kit_api.py sdpull_cli_job.py scheduled_pull.py; do cp -a "$R/$f" "$R/$f.bak-$STAMP"; done
install -m 0644 "$SRC/kit_api.py"        $R/kit_api.py
install -m 0644 "$SRC/linkpull.py"       $R/linkpull.py
install -m 0755 "$SRC/kit_pitch_fit.py"  $R/kit_pitch_fit.py
install -m 0755 "$SRC/sdpull_cli_job.py" $R/sdpull_cli_job.py
install -m 0755 "$SRC/scheduled_pull.py" $R/scheduled_pull.py
systemctl restart replay-control
for i in $(seq 1 20); do
  curl -s -o /dev/null http://127.0.0.1:8080/docs && break; sleep 1
done
systemctl is-active replay-control
KEY=$(grep '^CONTROL_KEY=' $R/env | tail -1 | cut -d= -f2-)
curl -s -o /dev/null -w "kit status cam10: %{http_code}\n" -H @<(printf "x-api-key: %s" "$KEY") http://127.0.0.1:8080/kit/cam10/status
echo "backups: $R/{kit_api,sdpull_cli_job,scheduled_pull}.py.bak-$STAMP"
echo "rollback: for f in kit_api sdpull_cli_job scheduled_pull; do cp -a $R/\$f.py.bak-$STAMP $R/\$f.py; done;" \
     "rm -f $R/linkpull.py $R/kit_pitch_fit.py; systemctl restart replay-control"
