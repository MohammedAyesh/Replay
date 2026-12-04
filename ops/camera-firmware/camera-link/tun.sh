#!/bin/sh
# /mnt/para/replay/tun.sh on cam3 (NT17, 4989) - outbound "Replay link" to vps1 (2026-12-01; cam1's tun.sh adapted).
# Started by tun_start.sh (from replay_keeper.sh every 45 s, only if not running). Log /tmp/replay/tun.log.
# Off switch: touch /mnt/para/replay/tun_disable (checked every loop). Reverse forwards only, to vps1 127.0.0.1:<base+x>:
#   +22 ssh (dropbear)   +80 http (nginx)   +9 Baichuan 9000 (reolink-cli)   +54 RTSP 554.  No agent on cam3.
# vps1's host key is pinned in $R/tunhome/.ssh/known_hosts; the camera's key may only open these listen ports there.
R=/mnt/para/replay
. $R/tun.conf             # HOST CAMN
B=$((20000 + 100 * CAMN))
export HOME=$R/tunhome
export LD_LIBRARY_PATH=/lib:/usr/lib:/usr/local/lib:/mnt/app
D=/mnt/app/dropbearmulti
while [ ! -f $R/tun_disable ]; do
  echo "$(date -u +%FT%TZ) connect $HOST base $B"
  $D dbclient -N -T -K 20 -o ExitOnForwardFailure=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -i $R/tun_key \
    -R 127.0.0.1:$((B+22)):127.0.0.1:22 \
    -R 127.0.0.1:$((B+80)):127.0.0.1:80 \
    -R 127.0.0.1:$((B+9)):127.0.0.1:9000 \
    -R 127.0.0.1:$((B+54)):127.0.0.1:554 \
    camtun@$HOST 2>&1
  echo "$(date -u +%FT%TZ) exited rc=$?"
  sleep 15
done
echo "$(date -u +%FT%TZ) disabled"
