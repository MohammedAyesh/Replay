#!/bin/sh
# /mnt/para/replay/tun_start.sh on cam3: called by replay_keeper.sh every 45 s. Starts tun.sh unless it is already
# running or /mnt/para/replay/tun_disable exists. Keeps /tmp/replay/tun.log under 64 KB (RAM).
R=/mnt/para/replay
[ -f $R/tun_disable ] && exit 0
[ -f $R/tun.sh ] && [ -f $R/tun_key ] || exit 0
mkdir -p /tmp/replay
P=/tmp/replay/tun.pid
LOG=/tmp/replay/tun.log
[ -f $LOG ] && [ "$(wc -c < $LOG)" -gt 65536 ] && tail -c 16384 $LOG > $LOG.t && mv $LOG.t $LOG
[ -f $P ] && kill -0 "$(cat $P)" 2>/dev/null && exit 0
sh $R/tun.sh >> $LOG 2>&1 < /dev/null &
echo $! > $P
