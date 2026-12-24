set -u
( sleep 1200 >/dev/null 2>&1; echo "WATCHDOG: the script ran too long"; kill -9 $$ ) & DOG=$!
# The launchd job with turns under way: how long it takes to go away, and what is left. A GitHub Mac only.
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
procs() { ps -axo pid=,ppid=,pgid=,stat=,command= | grep -E "target/debug/(botkins|bk-)|opencode|sleep 60[0]" | grep -v grep | sed -e "s#$PWD/target/debug/##g" -e "s#$D#D#g" | cut -c1-150; }
running() { for _ in $(seq 120); do bk status >/dev/null 2>&1 && return 0; sleep 0.5; done; echo "not running"; return 1; }
plist=$HOME/Library/LaunchAgents/app.botkins.terminal.plist
cat > "$D/model.mjs" <<JS
const { startModel } = await import("file://$PWD/tests/parity/model.mjs");
const slow = Array.from({ length: 400 }, (_, i) => "word" + i).join(" ");
await startModel((text) => text.startsWith("<conversation>") ? "A test chat"
  : text.includes("ZZRUN") ? { tools: [{ name: "bash", arguments: { command: "sleep 600", description: "waits" } }] }
  : text.includes("ZZTALK") ? { text: slow, pace: 500 } : "Hello from the stand-in model.", { port: 47615 });
console.log("ready");
JS
node "$D/model.mjs" > "$D/model.log" 2>&1 &
MODEL=$!

stamp "install"
bk service install || { echo "install failed"; exit 1; }
running || exit 1
bk relay off
# The supervisor's own lines, with their times.
/usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:BOTKINS_LOG string info" "$plist"
launchctl bootout "gui/$(id -u)/app.botkins.terminal"
for _ in $(seq 150); do launchctl print "gui/$(id -u)/app.botkins.terminal" >/dev/null 2>&1 || break; sleep 0.2; done
launchctl bootstrap "gui/$(id -u)" "$plist"
running
bk preferences set approval all --yes
bk providers set openai-api --base-url "http://127.0.0.1:47615/v1" --api completions --model botkins-test-model=completions --yes
printf 'made-up-provider-key' | bk providers login openai-api
bk bots add Nova --role Editor --instructions "Be brief." --model openai-api/botkins-test-model
bk bots add Kit --role Helper --instructions "Be kind." --model openai-api/botkins-test-model
perl -e 'alarm 60; exec @ARGV' "$B/botkins" --data-dir "$D/data" chat Nova -m "Say hello" 2>&1 | tail -3

round() {
  stamp "$1: a command running for Nova, a reply streaming for Kit"
  bk chat Nova -m "ZZRUN please" > "$D/nova.out" 2>&1 &
  bk chat Kit -m "ZZTALK please" > "$D/kit.out" 2>&1 &
  for _ in $(seq 120); do pgrep -f "sleep 60[0]" >/dev/null && break; sleep 0.5; done
  sleep 5
  echo "before:"; procs; pgrep -f "sleep 60[0]" >/dev/null || { echo "THE COMMAND IS NOT RUNNING"; tail -c 600 "$D/nova.out"; }
  : > "$D/data/logs/launchd.log"
  while :; do echo "--- $(now)"; procs; sleep 0.5; done > "$D/procs.txt" 2>&1 & WATCH=$!
  a=$(now); bk service uninstall --yes; b=$(now)
  sleep 1; kill $WATCH 2>/dev/null
  python3 -c "print('UNINSTALL $1: %.1f s (began %.1f)' % ($b - $a, $a))"
  echo "left one second after:"; procs
  sleep 30
  echo "left 30 s after:"; procs
  echo "=== timeline"; awk '/^---/{t=$2; next} {print t, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11}' "$D/procs.txt" | awk '{ k=$2; if (!(k in first)) { first[k]=$1; line[k]=$0 } last[k]=$1 } END { for (k in first) print "until " last[k] ": " line[k] }' | sort
  echo "=== launchd.log"; grep -vE "^\s*$" "$D/data/logs/launchd.log" | tail -40
  echo "=== database"; ls -la "$D/data/data" | grep -iE "db|sqlite|wal|shm|json" | head -20
  echo "=== nova"; tail -5 "$D/nova.out"; echo "=== kit"; tail -c 300 "$D/kit.out"; echo
  pkill -f "sleep 60[0]" && echo "(a command was still running and was ended now)"
}
round D
bk service install >/dev/null; running
round E
job="gui/$(id -u)/app.botkins.terminal"
pidof_job() { launchctl print "$job" 2>/dev/null | awk '$1=="pid" && $2=="=" {print $3; exit}'; }
bk service install >/dev/null; running
stamp "kickstart, no -k, on a job that runs"
a=$(pidof_job); launchctl kickstart "$job"; echo "exit $?"; sleep 2; echo "pid $a then $(pidof_job)"
for turn in after-restart after-kickstart; do
  /usr/libexec/PlistBuddy -c "Add :EnvironmentVariables:BOTKINS_LOG string info" "$plist"
  launchctl bootout "$job"; for _ in $(seq 150); do launchctl print "$job" >/dev/null 2>&1 || break; sleep 0.2; done
  launchctl bootstrap "gui/$(id -u)" "$plist"; running; sleep 8
  while :; do echo "$(now) $(pidof_job)"; sleep 0.2; done > "$D/pids-$turn" 2>&1 & WATCH=$!
  a=$(now)
  bk service refresh --no-restart; echo "refresh: exit $?"
  r=$(now)
  if [ $turn = after-restart ]; then bk service restart --yes; else bk service start; fi; echo "then: exit $?"
  s=$(now); running; b=$(now); sleep 8; kill $WATCH 2>/dev/null
  python3 -c "print('UPDATE $turn: refresh %.1f s, then %.1f s, answering after %.1f s' % ($r - $a, $s - $r, $b - $a))"
  echo "pids seen, with the first time of each:"; awk '$2 != "" && !seen[$2]++ {print "  " $1 - '"$a"' "  " $2}' "$D/pids-$turn"
done
bk service uninstall --yes
kill $MODEL $DOG
ls "$D/data/logs"
