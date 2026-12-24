# What test/terminal-e2e/macos.sh, macos-update.sh and macos-move.sh share. Sourced, not run.
#
# Those three install a LaunchAgent, write into the login keychain and use the folders a person's own
# Botkins would use. So they run only on GitHub's Macs, which are thrown away afterwards, and never
# where a Botkins is installed already.
#
# Each takes the folder that holds the built release: botkins-terminal-<version>-macos-arm64.tar.gz
# and install.sh, as `node scripts/package-terminal.mjs --only macos-arm64 --out <folder>` leaves it.

fail() { echo "FAILED: $*" >&2; exit 1; }
step() { printf '\n## %s\n' "$*"; }

plist=$HOME/Library/LaunchAgents/app.botkins.terminal.plist
job=gui/$(id -u)/app.botkins.terminal
root="$HOME/Library/Application Support/Botkins Terminal"
prefix=$HOME/.local/share/botkins-terminal

[ "${GITHUB_ACTIONS:-}" = true ] || { echo "This check installs a LaunchAgent and writes to the login keychain: it runs only on GitHub's Macs (GITHUB_ACTIONS=true)." >&2; exit 2; }
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || { echo "This is the check for a Mac with Apple silicon." >&2; exit 2; }
for found in "$plist" /Library/LaunchDaemons/app.botkins.terminal.plist "$root" "$prefix"; do
  [ ! -e "$found" ] || { echo "Botkins is already installed or has data here ($found). This check would replace it, so it stops." >&2; exit 2; }
done
if launchctl print "$job" >/dev/null 2>&1; then echo "A Botkins job is loaded already. This check would replace it, so it stops." >&2; exit 2; fi

here=$(cd "$(dirname "$0")" && pwd)
desktop=$(cd "$here/../.." && pwd)
built=${1:?"Say which folder holds the built release: $0 <folder>"}
built=$(cd "$built" && pwd -P)
tarball=$(ls "$built"/botkins-terminal-*-macos-arm64.tar.gz)
version=${tarball##*/botkins-terminal-}
version=${version%-macos-arm64.tar.gz}
# A short folder under its real name (/tmp is a link on a Mac): the control socket's path has to fit in a
# socket address, and the service's own files name folders that way.
work=$(cd "$(mktemp -d /tmp/bk-mac.XXXXXX)" && pwd -P)
server_pid=""
model_pid=""
# The runner's Node.js runs the stand-ins of this test. Botkins itself is given none.
node=$(command -v node)

# A port nothing listens on, above 10000: it has to be five digits for the mirror's address (below).
free_port() { "$node" -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'; }
# One value out of the JSON on standard input: `json .chat.status`.
json() { "$node" -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const x=eval("JSON.parse(s)"+process.argv[1]);console.log(x===undefined||x===null?"":x)}catch{console.log("")}})' "$1"; }
bk() { "$HOME/.local/bin/botkins" "$@"; }
run() { printf '$ botkins %s\n' "$*"; bk "$@"; }
status_field() { bk status --json 2>/dev/null | json "$1" || true; }
# The service's process, or nothing while it doesn't run.
pid_of() { [ "$(status_field .running)" != true ] || status_field .pid; }
# Waits until the service answers on version <$1>, for as long as launchd may take to start a background job.
running_on() {
  for _ in $(seq 1 90); do [ "$(status_field .version)" = "$1" ] && return 0; sleep 1; done
  launchctl print "$job" 2>&1 | grep -E "^\s*(state|pid|runs|last exit code) =" || true
  tail -n 20 "$root/logs/botkins.log" 2>/dev/null || true
  fail "The service is not running on Botkins $1."
}
# Waits until the service is another process than <$1>.
new_process() {
  now=""
  for _ in $(seq 1 90); do now=$(pid_of); [ -n "$now" ] && [ "$now" != "$1" ] && break; sleep 1; done
  echo "pid $1 → ${now:-not running}"
  [ -n "$now" ] && [ "$now" != "$1" ] || fail "$2"
}
phone() { "$node" "$desktop/test/fixtures/phone.mjs" "$@"; }
# Neither the supervisor, a role of it, nor a helper that announces it on the local network is left.
gone() {
  local left='/botkins-host|/bk-exec|dns-sd -R .*_botkins'
  for _ in $(seq 1 30); do pgrep -f "$left" >/dev/null 2>&1 || return 0; sleep 1; done
  ps -axo pid,ppid,command | grep -E "$left" | grep -v grep || true
  return 1
}
# The running service is announced by one helper: none is left announcing for a host that ended.
announced_once() {
  local count=0
  for _ in $(seq 1 15); do
    count=$(ps -axo command= | grep -c '^/usr/bin/dns-sd -R .*_botkins\._tcp' || true)
    [ "$count" != 1 ] || return 0
    sleep 1
  done
  ps -axo pid=,ppid=,command= | grep '/usr/bin/dns-sd -R' | grep -v grep >&2 || true
  fail "$count helpers announce this computer. The running service has one."
}
# Every process of the job: the one launchd started, and all that came of it.
job_pid() { launchctl print "$job" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }'; }
job_processes() {
  local top
  top=$(job_pid)
  [ -n "$top" ] || return 0
  ps -axo pid=,ppid= | awk -v top="$top" '{ parent[$1] = $2 } END { for (p in parent) { q = p; while (q > 1 && q != top) q = parent[q]; if (q == top) print p } }' | sort -n
}
# Whether a process of the job is Node.js.
runs_node() {
  local pid
  for pid in $(job_processes); do
    case $(ps -o comm= -p "$pid" 2>/dev/null) in node | */node) return 0 ;; esac
  done
  return 1
}
# A phone pairs on the local network, gets a reply that arrives in pieces, and keeps the pairing in <$1>.
pair_phone() {
  url=$(bk pair --json | json .url)
  [ -n "$url" ] || fail "There was no link to pair with."
  phone --link "$url" --via lan --save "$1" --name "Fixture phone" --bot Nova --message "$2" > "$work/phone.json" || fail "The phone could not pair and chat."
  cat "$work/phone.json"
  [ "$(json .chat.pieces < "$work/phone.json")" -gt 1 ] || fail "The reply did not stream to the phone."
  [ "$(json .route < "$work/phone.json")" = direct ] || fail "The phone did not connect directly."
}
# The paired phone <$1> says <$2> and gets the whole answer.
phone_chats() {
  phone --pairing "$1" --via lan --bot Nova --message "$2" > "$work/phone.json" || fail "The paired phone could not chat."
  cat "$work/phone.json"
  [ "$(json .chat.status < "$work/phone.json")" = Completed ] || fail "The phone's chat did not complete."
}
chats() {
  local reply
  reply=$(bk chat Nova -m "$1") || fail "The bot could not be chatted with."
  printf '%s\n' "$reply"
  case $reply in *"stand-in model"*) ;; *) fail "The bot did not answer." ;; esac
}

# The service goes: nothing of it runs or answers afterwards.
uninstall() {
  local top
  top=$(job_pid)
  # A service that has not left some seconds after it was asked to is looked at while it still runs:
  # launchd kills it after twenty, and then there is nothing left to see.
  (
    trap - EXIT
    sleep 8
    [ -n "$top" ] && kill -0 "$top" 2>/dev/null || exit 0
    ps -o pid,ppid,stat,wchan,command -p "$top"
    sudo sample "$top" 1 -mayDie
  ) > "$work/slow-to-leave.txt" 2>&1 &
  run service uninstall --yes
  [ ! -e "$plist" ] || fail "The LaunchAgent file is still there."
  ! launchctl print "$job" >/dev/null 2>&1 || fail "The job is still loaded after it was uninstalled."
  ! bk status >/dev/null 2>&1 || fail "The service still answers after it was uninstalled."
  gone || fail "The service's processes were still there after it was uninstalled."
}

# ── The stand-ins ────────────────────────────────────────────────────────────────────────────────

# What a test does is not use of the product: nothing is reported to the project. A launchd job does not
# take this shell's environment, so it is set for the whole session too.
export DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0
quiet_session() { launchctl setenv DO_NOT_TRACK 1; launchctl setenv BOTKINS_TELEMETRY 0; }

start_model() {
  port_model=$(free_port)
  "$node" "$here/model.mjs" "$port_model" > "$work/model.log" 2>&1 &
  model_pid=$!
}
# A provider by key, at the stand-in model, and a bot that uses it.
provider_and_bot() {
  run providers set openai-api --base-url "http://127.0.0.1:$port_model/v1" --api completions --model botkins-test-model=completions --yes
  printf 'made-up-provider-key' | bk providers login openai-api
  run bots add Nova --role Editor --instructions "Be brief." --model openai-api/botkins-test-model
}

# The release mirror stands in for GitHub under a name as long as the project's own address, so that the
# built programs can be told to ask it (rust-versions.mjs).
mirror_host=releases.mirror.example.test
start_mirror() {
  grep -q "$mirror_host" /etc/hosts || echo "127.0.0.1 $mirror_host" | sudo tee -a /etc/hosts >/dev/null
  port_release=$(free_port)
  mirror=http://$mirror_host:$port_release
  mkdir -p "$work/release"
  "$node" "$here/mirror.mjs" "$work/release" "$port_release" 127.0.0.1 > "$work/mirror.log" 2>&1 &
  server_pid=$!
}
# Says which release is the latest: the mirror's /releases/latest then leads to it, as GitHub's does.
latest() { printf '%s\n' "$1" > "$work/release/latest"; }

# A key made for this run, which signs the releases it serves.
make_key() {
  mkdir -m 700 "$work/gnupg"
  GNUPGHOME=$work/gnupg gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key "Botkins e2e test key <e2e@example.invalid>" ed25519 sign 1d 2>/dev/null
  fingerprint=$(GNUPGHOME=$work/gnupg gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')
  GNUPGHOME=$work/gnupg gpg --batch --yes --armor --output "$work/key.asc" --export "$fingerprint"
}
# Signs release <$1> of the mirror as a release of the project is signed: a list of checksums, and the key.
sign_release() {
  local release=$work/release/v$1
  cp "$built/install.sh" "$release/install.sh"
  cp "$work/key.asc" "$release/botkins-release.asc"
  (cd "$release" && shasum -a 256 botkins-terminal-*.tar.gz > SHA256SUMS)
  GNUPGHOME=$work/gnupg gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$release/SHA256SUMS.asc" "$release/SHA256SUMS"
}

# The real installer, fetched and run as the guide says, but from the mirror and trusting this run's key.
# Its PATH holds no Node.js: the host is a program of its own. GnuPG is the only thing added to the system's.
tools_only() {
  mkdir -p "$work/tools"
  for tool in gpg gpgv; do ln -sf "$(command -v "$tool")" "$work/tools/$tool"; done
  printf '%s' "$work/tools:/usr/bin:/bin:/usr/sbin:/sbin"
}
install_release() {
  printf '$ curl -fsSL <mirror>/releases/download/v%s/install.sh | sh -s -- --release-url <mirror>/releases/download --version %s --release-fingerprint <this run'"'"'s>\n' "$1" "$1"
  curl -fsSL "$mirror/releases/download/v$1/install.sh" > "$work/install.sh"
  PATH=$(tools_only) sh "$work/install.sh" --release-url "$mirror/releases/download" --version "$1" --release-fingerprint "$2"
}

# ── The end ──────────────────────────────────────────────────────────────────────────────────────

# The logs are kept for the workflow to save when something fails.
keep_logs() {
  [ -n "${BOTKINS_E2E_LOGS:-}" ] || return 0
  mkdir -p "$BOTKINS_E2E_LOGS"
  cp "$root"/logs/*.log "$work"/*.log "$plist" "$prefix/last-update.json" "$BOTKINS_E2E_LOGS/" 2>/dev/null || true
}
# What there is to see of a service that did not do what was asked: what the updater left, the job
# file, the processes, and what launchd itself wrote down about the job.
diagnose() {
  echo "--- the job"; launchctl print "$job" 2>&1 | grep -E "^\s*(state|pid|runs|last exit code) =" || true
  echo "--- the install folder"; ls -l "$prefix" 2>&1 || true
  echo "--- the last install"; cat "$prefix/last-update.json" 2>&1 || true
  echo "--- the job file"; cat "$plist" 2>&1 || true
  echo "--- processes (pid ppid group state)"; ps -axo pid,ppid,pgid,stat,command | grep -i botkins | grep -v grep | cut -c1-200 || true
  [ ! -s "$work/slow-to-leave.txt" ] || { echo "--- the service, eight seconds after it was asked to leave"; head -n 90 "$work/slow-to-leave.txt" | cut -c1-200; }
  echo "--- the log"; tail -n 40 "$root/logs/botkins.log" 2>/dev/null || true
  echo "--- launchd"; sudo log show --last 10m --info --style compact --predicate 'process == "launchd" AND eventMessage CONTAINS "botkins"' 2>&1 | tail -n 150 | cut -c1-240 || true
}
cleanup() {
  status=$?
  [ "$status" -eq 0 ] || diagnose >&2
  keep_logs
  bk service uninstall --yes >/dev/null 2>&1 || true
  launchctl bootout "$job" >/dev/null 2>&1 || true
  rm -f "$plist" "$plist.bak"
  [ -z "$server_pid" ] || kill "$server_pid" 2>/dev/null || true
  [ -z "$model_pid" ] || kill "$model_pid" 2>/dev/null || true
  GNUPGHOME=$work/gnupg gpgconf --kill gpg-agent 2>/dev/null || true
  return "$status"
}
trap cleanup EXIT
