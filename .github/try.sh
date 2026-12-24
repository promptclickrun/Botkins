set -u
# How long the launchd job takes to go away, and how often an update starts the host. A GitHub Mac only.
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "Only on GitHub's own machines."; exit 2; }
cargo build -p bk-host -p bk-compute -p bk-cli --bins --locked 2>&1 | tail -3
B=$PWD/target/debug
D=$RUNNER_TEMP/bk
mkdir -p "$D"
launchctl setenv DO_NOT_TRACK 1
launchctl setenv BOTKINS_TELEMETRY 0
export DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0
now() { python3 -c 'import time; print("%.1f" % time.time())'; }
stamp() { echo "[$(now)] $*"; }
bk() { "$B/botkins" --data-dir "$D/data" "$@"; }
procs() { ps -axo pid=,ppid=,pgid=,stat=,command= | grep -E "target/debug/(botkins|bk-)|opencode" | grep -v grep | cut -c1-200; }
watch_procs() { while :; do echo "--- $(now)"; procs; sleep 1; done > "$D/procs.txt" 2>&1 & WATCH=$!; }
end_watch() { kill "$WATCH" 2>/dev/null; }
running() { for _ in $(seq 120); do bk status >/dev/null 2>&1 && return 0; sleep 0.5; done; echo "not running"; return 1; }
plist=$HOME/Library/LaunchAgents/app.botkins.terminal.plist
louder() {
  # The supervisor's own lines, with their times.
  /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:BOTKINS_LOG string info" "$plist"
  launchctl bootout "gui/$(id -u)/app.botkins.terminal"
  for _ in $(seq 150); do launchctl print "gui/$(id -u)/app.botkins.terminal" >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap "gui/$(id -u)" "$plist"
}

stamp "install"
bk service install || { echo "install failed"; exit 1; }
running || { tail -50 "$D/data/logs/"*.log; exit 1; }
bk relay off || true
sleep 8

stamp "A: uninstall, the job as installed (quiet)"
watch_procs
a=$(now); bk service uninstall --yes; b=$(now); end_watch
python3 -c "print('UNINSTALL A: %.1f s' % ($b - $a))"
echo "left after A:"; procs
cat "$D/procs.txt"

stamp "B: uninstall with the processes' lines in launchd.log"
bk service install >/dev/null; running
louder; running; sleep 8
: > "$D/data/logs/launchd.log"
watch_procs
a=$(now); bk service uninstall --yes; b=$(now); end_watch
python3 -c "print('UNINSTALL B: %.1f s (began %.1f)' % ($b - $a, $a))"
echo "left after B:"; procs
cat "$D/procs.txt"
echo "=== launchd.log"; cat "$D/data/logs/launchd.log"
echo "=== host.log"; tail -40 "$D/data/logs/host.log"

stamp "C: an update that changes the job: the new version's refresh, then the restart, as the updater does them"
bk service install >/dev/null; running
python3 - "$plist" <<'PY'
import re, sys
p = sys.argv[1]
t = open(p).read()
t = re.sub(r"  <key>ProcessType</key>\n  <string>Background</string>\n", "", t)
open(p, "w").write(t)
PY
louder 2>/dev/null; running; sleep 8
: > "$D/data/logs/launchd.log"
before=$(grep -c "starting" "$D/data/logs/host.log")
a=$(now)
bk service refresh --no-restart --json; r=$(now)
bk service restart --yes; s=$(now)
sleep 1
running; b=$(now)
python3 -c "print('UPDATE C: refresh %.1f s, restart %.1f s, answering after %.1f s' % ($r - $a, $s - $r, $b - $a))"
sleep 8
echo "starts of the host: $(( $(grep -c "starting" "$D/data/logs/host.log") - before ))"
echo "=== launchd.log"; cat "$D/data/logs/launchd.log"
echo "=== host.log"; tail -40 "$D/data/logs/host.log"
bk service uninstall --yes
echo "left at the end:"; procs
