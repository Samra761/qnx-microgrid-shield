#!/bin/sh
# run_demo.sh - one-shot launcher ON THE QNX TARGET
#   cd ~/mg && ./run_demo.sh            interactive fault injector
#   cd ~/mg && ./run_demo.sh --stream   automated continuous demo
# Starts grid_resmgr and protection_relay in the background if they are not
# already running, then runs fault_sim in the foreground with your arguments.
case "$0" in */*) cd "${0%/*}" || exit 1 ;; esac

if [ ! -e /dev/microgrid ]; then
    echo "[run_demo] starting grid_resmgr -> /dev/microgrid"
    ./grid_resmgr -v &
    sleep 1
fi

if [ ! -e /dev/name/local/microgrid_relay ]; then
    echo "[run_demo] starting protection_relay (SCHED_FIFO 30)"
    ./protection_relay -q &
    sleep 1
fi

echo "[run_demo] stop background services later with: slay protection_relay; slay grid_resmgr"
exec ./fault_sim "$@"
