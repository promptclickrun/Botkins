#!/bin/sh
# Drives the simulator through the measuring run: launch, the Threads list, then a very long chat.
# The app's probe (src/dev/PerfProbe.tsx) posts its frame counts to scripts/perf-collect.mjs, and
# this script tells the collector which step is under way. Between steps it waits until the app
# draws at full rate again, so a step's length is also how long the app took to settle.
#
#   scripts/perf-drive.sh "<agent-device command>" [collector url]
#
# Before: the demo computer runs with BOTKINS_DEV_CHATS=1200 BOTKINS_DEV_LONG_CHAT=2000, the phone is
# paired with it, Metro runs with EXPO_PUBLIC_BOTKINS_PERF=1, and the collector is started fresh.
set -u
AD="$1"
URL="${2:-http://127.0.0.1:8097}"
APP="${BOTKINS_PERF_APP:-app.botkins.mobile}"
PORT="${BOTKINS_PERF_METRO_PORT:-8089}"

mark() { curl -s "$URL/mark?name=$1" > /dev/null; echo "== $1"; }
# Waits until the app has drawn at full rate for three seconds in a row, at most $1 seconds.
quiet() {
  n=0
  while [ "$n" -lt "$1" ]; do
    [ "$(curl -s "$URL/quiet?need=3")" = "1" ] && return 0
    sleep 1
    n=$((n + 1))
  done
  echo "   (not quiet after $1 s)"
}
# Taps "$1" until the app says it is on route $2 (a tap right after a launch is sometimes not taken).
tap_to() {
  n=0
  while [ "$n" -lt 6 ]; do
    $AD press "$1" > /dev/null 2>&1
    m=0
    while [ "$m" -lt 4 ]; do
      sleep 0.5
      [ "$(curl -s "$URL/where")" = "$2" ] && return 0
      m=$((m + 1))
    done
    n=$((n + 1))
  done
  echo "   (never reached $2)"
  return 1
}
# $1 flings of the finger from y=$2 to y=$3.
flings() { $AD swipe 220 "$2" 220 "$3" --count "$1" --pause-ms 700 > /dev/null; }

# BOTKINS_PERF_LAUNCH_ARGS: words handed to the app as it starts. "-RCT_enableDev NO -RCT_enableMinification YES"
# makes a development build ask Metro for a release bundle, which is what a person's phone runs.
ARGS=""
for word in ${BOTKINS_PERF_LAUNCH_ARGS:-}; do ARGS="$ARGS --launch-args $word"; done

mark launch
# shellcheck disable=SC2086
$AD open "$APP" --relaunch --metro-port "$PORT" $ARGS > /dev/null
sleep 4
quiet 400

mark threads-open
tap_to 'label="Threads"' /chats
quiet 400

mark threads-scroll
flings 14 760 220
flings 8 220 760
mark threads-settle
quiet 120

# Tapping the tab again takes the list back to its top, where the long chat is pinned.
$AD press 'label="Threads"' > /dev/null
sleep 3
mark chat-open
$AD press 'label="The long one, pinned"' > /dev/null || { echo "the long chat was not found"; mark end; exit 1; }
sleep 2
quiet 240
echo "   on $(curl -s "$URL/where")"

mark chat-scroll-back
flings 14 300 760
mark chat-scroll-forward
flings 14 760 300
mark chat-settle
quiet 120

mark chat-leave
$AD back > /dev/null
sleep 2
quiet 240

mark end
