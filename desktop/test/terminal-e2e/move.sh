#!/usr/bin/env bash
# A server moves from the JavaScript terminal host to the Rust one, back, and on again, on a clean
# Linux container with systemd. Nothing of it may be lost either way.
#
# The JavaScript release is installed with the real installer, and the server is filled: chats,
# bots, a paired phone, saved credentials and a provider's key in the vault, a project with a to-do
# and a note, a task, a routine, a wiki page and settings. Then:
#
#   to Rust    `botkins update`, asked for as a phone asks: the JavaScript host's own updater
#              installs the Rust release, which writes its service file and takes the same data
#              folder and host key. Everything is there, and it is used.
#   back       the installer, with --version of the JavaScript release. Everything is there, with
#              what was made on the Rust host, and it is used.
#   on again   the installer, with --version of the Rust release.
#
# What the command line says as JSON is kept after each step and compared (move-state.mjs), and
# the phone paired on the first host chats with each. The releases are this run's own: a mirror on
# this computer (mirror.mjs), signed with a key made for this run. The JavaScript release takes its
# updates from that mirror and key (units-versions.mjs) and has the version before this checkout's;
# the Rust release is this checkout's, as it is. The model is a stand-in on this computer and the
# phone a stand-in client: no account is used, and the relay is off.
#
#   test/terminal-e2e/move.sh [--arch arm64|x64] [--keep]
#
# Needs Docker, Node.js 24, GnuPG and what scripts/build-host.mjs says that a host for Linux is
# built with (or BOTKINS_HOST_BIN, a host that is built). --arch and BOTKINS_E2E_NAME are as in
# run.sh.
set -euo pipefail

keep=0
arch=""
while [ $# -gt 0 ]; do
  case $1 in
    --keep) keep=1 ;;
    --arch) arch=${2:-}; shift ;;
    *) echo "Unknown option $1" >&2; exit 2 ;;
  esac
  shift
done

here=$(cd "$(dirname "$0")" && pwd)
desktop=$(cd "$here/../.." && pwd)
new=$(node -p 'require(process.argv[1]).version' "$desktop/package.json")
old=$(node -p 'const [a,b,c]=process.argv[1].split(".").map(Number); c>0 ? [a,b,c-1].join(".") : [a,b-1,99].join(".")' "$new")
work=$(mktemp -d "${TMPDIR:-/tmp}/bk-move.XXXXXX")
name=${BOTKINS_E2E_NAME:-bk-move}-move-$$
image=${BOTKINS_E2E_NAME:-botkins-e2e}-debian
port() { node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'; }
port_release=$(port)
port_link=$(port)
port_model=$(port)
server_pid=""
model_pid=""
cleanup() {
  [ -z "$server_pid" ] || kill "$server_pid" 2>/dev/null || true
  [ -z "$model_pid" ] || kill "$model_pid" 2>/dev/null || true
  GNUPGHOME=$work/gnupg gpgconf --kill gpg-agent 2>/dev/null || true
  if [ "$keep" -eq 0 ]; then
    docker rm -f "$name" >/dev/null 2>&1 || true
    rm -rf "$work"
  else
    echo "Kept: container $name, folder $work"
  fi
}
trap cleanup EXIT

step() { printf '\n## %s\n' "$*"; }
in_box() { docker exec "$name" "$@"; }
box() { printf '$ %s\n' "$*"; docker exec "$name" sh -c "$*"; }
# The same, with something to read on its standard input, which is never shown.
box_in() { printf '$ %s  (value on standard input)\n' "$2"; printf '%s' "$1" | docker exec -i "$name" sh -c "$2"; }
json() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s);console.log(eval("v"+process.argv[1]))})' "$1"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
phone() { node "$desktop/test/fixtures/phone.mjs" "$@"; }
ready='timeout 90 sh -c "until botkins status >/dev/null 2>&1; do sleep 1; done"'
wait_ready() { in_box sh -c "$ready" || { in_box sh -c 'journalctl -u botkins --no-pager | tail -n 20' || true; fail "The service did not answer within 90 seconds."; }; }
# Which host the service runs, of which version, on which host key.
runs() {
  wait_ready
  local version program
  version=$(in_box botkins status --json | json .version)
  program=$(in_box sh -c 'tr "\0" " " < /proc/$(systemctl show botkins -p MainPID --value)/cmdline')
  echo "Running: Botkins $version ($program)"
  [ "$version" = "$1" ] || fail "The service runs Botkins $version, not $1."
  case $2 in
    rust) case $program in *botkins-host*) ;; *) fail "The service does not run the Rust host." ;; esac ;;
    js) case $program in *cli/botkins.mjs*) ;; *) fail "The service does not run the JavaScript host." ;; esac ;;
  esac
  in_box sh -c 'sha256sum /etc/botkins/host.key | cut -c1-64' > "$work/key.now"
  if [ -f "$work/key.first" ]; then cmp -s "$work/key.first" "$work/key.now" || fail "The host key changed."; else cp "$work/key.now" "$work/key.first"; fi
}
doctor() {
  in_box botkins doctor > "$work/doctor.txt" || true
  grep -E "^(FAIL|Nothing needs|[0-9]+ thing)" "$work/doctor.txt" || true
  grep -q "^FAIL" "$work/doctor.txt" && fail "Doctor found something wrong." || true
}
# What the command line says the server holds, one file for each list.
snapshot() {
  local out=$work/snap/$1 id
  mkdir -p "$out"
  one() { local file=$1; shift; in_box botkins "$@" --json > "$out/$file.json" || fail "botkins $* failed."; }
  one bots bots list
  one chats chats list
  for id in $(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log((Array.isArray(v)?v:v.chats).map(c=>c.id).join(" "))' "$out/chats.json"); do one "messages-$id" chats messages "$id"; done
  one devices devices list
  one credentials credentials list
  one vault vault list
  one tasks tasks list
  one routines routines list
  one projects projects list
  one todos todos list Site
  one notes notes list
  one preferences preferences show
  one config config get
  one wiki wiki tree
  one providers providers list
  in_box botkins wiki show about-the-site > "$out/page.txt" || fail "The wiki page could not be read."
  node -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],JSON.stringify({text:fs.readFileSync(process.argv[1],"utf8")}))' "$out/page.txt" "$out/page.json"
}
same() { node "$here/move-state.mjs" "$work/snap/$1" "$work/snap/$2" "${@:3}" || fail "The server does not hold the same after this step."; }
# The phone that was paired on the first host comes back and chats.
phone_chats() {
  phone --pairing "$work/pairing.json" --via lan --bot Nova --message "$1" > "$work/phone.json" || fail "The paired phone could not chat."
  [ "$(json .chat.status < "$work/phone.json")" = Completed ] || fail "The paired phone's chat did not finish: $(cat "$work/phone.json")"
  echo "The paired phone chatted: $(json .chat.reply < "$work/phone.json")"
}

step "Build the two releases: Botkins $old in JavaScript and $new in Rust, signed with a key made for this run"
[ -n "$arch" ] || arch=$(docker version --format '{{.Server.Arch}}')
case $arch in
  arm64|aarch64) target=linux-arm64 platform=linux/arm64 ;;
  x64|amd64|x86_64) target=linux-x64 platform=linux/amd64 ;;
  *) fail "Unknown architecture: $arch." ;;
esac
mkdir -p "$work/build" "$work/release"
(cd "$desktop" && node scripts/package-terminal.mjs --only "$target" --out "$work/release/v$new" | tail -n 1)
(cd "$desktop" && node scripts/package-terminal.mjs --js --only "$target" --out "$work/build" | tail -n 1)
mkdir -m 700 "$work/gnupg"
export GNUPGHOME=$work/gnupg
gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key "Botkins e2e test key <e2e@example.invalid>" ed25519 sign 1d 2>/dev/null
fingerprint=$(gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')
gpg --batch --yes --armor --output "$work/key.asc" --export "$fingerprint"
base=http://host.docker.internal:$port_release
node "$here/units-versions.mjs" --tarball "$work"/build/botkins-terminal-*-"$target".tar.gz --out "$work/release" --mirror "$base" --key "$work/key.asc" --fingerprint "$fingerprint" --as "$old"
for version in "$old" "$new"; do
  release=$work/release/v$version
  cp "$work/build/install.sh" "$release/install.sh"
  cp "$work/key.asc" "$release/botkins-release.asc"
  (cd "$release" && shasum -a 256 botkins-terminal-*.tar.gz > SHA256SUMS)
  gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$release/SHA256SUMS.asc" "$release/SHA256SUMS"
done
unset GNUPGHOME
printf '%s\n' "$old" > "$work/release/latest"
node "$here/mirror.mjs" "$work/release" "$port_release" 0.0.0.0 > "$work/http.log" 2>&1 &
server_pid=$!
node "$here/model.mjs" "$port_model" > "$work/model.log" 2>&1 &
model_pid=$!
install_version() { box "curl -fsSL $base/releases/download/v$1/install.sh | sh -s -- --release-url $base/releases/download --version $1 --release-fingerprint $fingerprint" | tail -n 8; }

step "A clean Debian container with systemd, and the JavaScript host ($old) installed by the installer"
docker build -q --platform "$platform" -t "$image:${target#linux-}" "$here" >/dev/null
docker run -d --name "$name" --platform "$platform" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock --tmpfs /tmp --add-host host.docker.internal:host-gateway -p "127.0.0.1:$port_link:$port_link" "$image:${target#linux-}" >/dev/null
for _ in $(seq 1 60); do [ "$(in_box systemctl is-system-running 2>/dev/null || true)" = running ] && break; sleep 1; done
# What a test does is not use of the product: the service reports nothing to the project.
in_box sh -c 'mkdir -p /etc/systemd/system/botkins.service.d && printf "[Service]\nEnvironment=DO_NOT_TRACK=1\n" > /etc/systemd/system/botkins.service.d/e2e.conf'
install_version "$old"
wait_ready
box "botkins relay off && botkins config set link.port $port_link && botkins config set link.addresses 127.0.0.1 && botkins service restart --yes"
runs "$old" js

step "The server is filled on the JavaScript host"
here_ip=$(in_box getent ahostsv4 host.docker.internal | awk '{ print $1; exit }')
box "botkins providers set openai-api --base-url http://$here_ip:$port_model/v1 --api completions --model botkins-test-model=completions --yes"
box_in "made-up-provider-key" 'botkins providers login openai-api'
model=openai-api/botkins-test-model
box "botkins bots add Nova --role Editor --instructions 'Be brief.' --model $model"
box "botkins bots add Kit --role Helper --instructions 'Be kind.' --model $model"
box 'botkins chat Nova -m "Say hello from the terminal"'
box 'botkins chat Nova --new -m "A second chat, about the site"'
url=$(in_box botkins pair --json | json .url)
phone --link "$url" --via lan --save "$work/pairing.json" --name "Fixture phone" --bot Nova --message "Hello from the phone" > "$work/phone.json" || fail "The phone could not pair."
box 'botkins devices rename "Fixture phone" "Kitchen phone" && botkins devices set-person "Kitchen phone" "Sam"'
box_in "made-up-token-1" 'botkins credentials save "Build token"'
box_in "made-up-password" 'botkins credentials save "Site login" --kind login --username sam --website https://example.invalid'
box 'botkins projects add --name Site --description "The site"'
box 'botkins todos add Site "Pick the colors"'
box 'botkins notes add Site "We use plain HTML" --kind decision'
box 'botkins tasks add "Write the release notes" --bot Nova --project Site'
box 'botkins routines add "Morning check" --bot Nova --prompt "Say good morning" --cadence daily --at 07:00 --yes'
box 'botkins routines pause "Morning check"'
box 'botkins wiki add About the site'
box 'botkins preferences set appearance.theme dark && botkins preferences set notifications.replies off && botkins preferences set timezones.home Europe/Berlin'
box 'botkins config set updates.auto false'
box 'botkins vault list; botkins credentials list'
# What happens by itself after a chat (its title, for one) ends before the server is looked at.
sleep 20
doctor
snapshot 1-js
grep -q '"Site login"' "$work/snap/1-js/credentials.json" || fail "The snapshot is missing what was made."

step "To Rust: the JavaScript host's own updater installs $new, asked for as a phone asks"
printf '%s\n' "$new" > "$work/release/latest"
started_before=$(in_box systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)
box 'runuser -u botkins -- botkins update' || fail "The service did not take the request for an update."
for _ in $(seq 1 60); do [ "$(in_box systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)" != "$started_before" ] && break; sleep 2; done
for _ in $(seq 1 200); do
  state=$(in_box systemctl show botkins-update.service -p ActiveState --value)
  [ "$state" = activating ] || [ "$state" = active ] || break
  sleep 3
done
box 'journalctl -u botkins-update.service --no-pager -o cat -n 9; systemctl show botkins-update.service -p Result'
[ "$(in_box systemctl show botkins-update.service -p Result --value)" = success ] || fail "The update job ended badly."
runs "$new" rust
in_box botkins status --json > "$work/status.json"
echo "The last install, as the service tells a phone: $(json '.update.last?.from + " to " + v.update.last?.to + ", ok: " + v.update.last?.ok + " " + (v.update.last?.message ?? "")' < "$work/status.json")"
[ "$(json .update.last?.ok < "$work/status.json")" = true ] || fail "The service does not say that the update went well."
doctor
snapshot 2-rust
same 1-js 2-rust --hosts

step "The Rust host is used"
box 'botkins chat Nova -m "Hello from the Rust host"'
phone_chats "And from the phone, on the Rust host"
box "botkins bots add Ada --role Tester --instructions 'Check it.' --model $model"
box 'botkins chat Ada -m "Hello Ada"'
box_in "made-up-token-2" 'botkins credentials save "Rust token"'
box 'botkins todos add Site "Write the pages"'
box 'botkins notes add Site "Pages are done" --kind handoff'
box 'botkins tasks add "Check the links" --bot Ada --project Site'
box 'botkins routines add "Evening check" --bot Ada --prompt "Say good night" --cadence daily --at 19:00 --yes'
box 'botkins routines pause "Evening check"'
box 'botkins preferences set appearance.textSize large'
# The one value this part changes rather than adds; the comparisons across it say so.
textsize=(--changed preferences.appearance.textSize)
sleep 20
snapshot 3-rust
same 2-rust 3-rust --added "${textsize[@]}"
grep -q '"Evening check"' "$work/snap/3-rust/routines.json" || fail "What was made on the Rust host is not listed."

step "Back to JavaScript, with the installer and --version $old"
box "ls /opt/botkins"
install_version "$old"
runs "$old" js
doctor
snapshot 4-js
same 3-rust 4-js --hosts
# All that the JavaScript host had at first is there again, its own settings and providers among them.
same 1-js 4-js --added "${textsize[@]}"

step "The JavaScript host is used again"
box 'botkins chat Nova -m "Back on the JavaScript host"'
phone_chats "And the phone, back on the JavaScript host"
box 'botkins tasks add "Say goodbye" --bot Nova --project Site'
box_in "made-up-token-3" 'botkins credentials save "Back token"'
sleep 20
snapshot 5-js
same 4-js 5-js --added

step "On to Rust again, with the installer and --version $new"
install_version "$new"
runs "$new" rust
doctor
snapshot 6-rust
same 5-js 6-rust --hosts
phone_chats "Once more, on the Rust host"

step "No secret in the journal or the log"
[ "$(in_box sh -c 'journalctl -u botkins --no-pager | grep -c "made-up-provider-key\|made-up-token\|made-up-password\|botkins://pair" || true')" = 0 ] || fail "A secret is in the journal."
[ "$(in_box sh -c 'grep -rl "made-up-provider-key\|made-up-token\|made-up-password" /var/lib/botkins 2>/dev/null | wc -l')" = 0 ] || { in_box sh -c 'grep -rl "made-up-provider-key\|made-up-token\|made-up-password" /var/lib/botkins'; fail "A secret lies in the data folder as it is."; }
echo "none"

echo
echo "MOVE: PASSED"
