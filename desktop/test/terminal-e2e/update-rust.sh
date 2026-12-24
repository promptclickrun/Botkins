#!/usr/bin/env bash
# The Rust terminal host updates itself, end to end, on a clean Linux container with systemd.
#
# An update is started the way a paired phone starts one: the service's own user asks the service,
# the service leaves its request, systemd's watch starts the root job, and the root job downloads
# the latest release, checks its signature, installs it, has it write its service files, restarts
# the service and watches it. There are three versions (test/terminal-e2e/rust-versions.mjs makes
# them out of one built tarball):
#
#   A   this checkout, installed with the real installer
#   B   A with a higher version
#   C   B with a higher version still, and a host that ends as soon as it starts
#
# A installs B: the service runs B, its data is all there and a bot answers.
# B installs C: C doesn't stay up, so B is put back, and the service says so.
#
# The releases are this run's own: a mirror on this computer (test/terminal-e2e/mirror.mjs, which
# answers as GitHub's release pages do), signed with a key made for this run. The three versions
# name that mirror and that key where the programs name GitHub and the Botkins release key, and are
# otherwise the programs as built. So this proves the update, and proves nothing about a release of
# the project (test/terminal-e2e/from-release.sh does that). The model is a stand-in on this
# computer: no account is used, and the relay is off.
#
#   test/terminal-e2e/update-rust.sh [--arch arm64|x64] [--keep]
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
work=$(mktemp -d "${TMPDIR:-/tmp}/bk-update.XXXXXX")
name=${BOTKINS_E2E_NAME:-bk-update}-update-$$
image=${BOTKINS_E2E_NAME:-botkins-e2e}-debian
port() { node -e 'const s=require("net").createServer().listen(0,()=>{console.log(s.address().port);s.close()})'; }
port_release=$(port)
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
box_in() { printf '$ %s  (value on standard input)\n' "$2"; printf '%s' "$1" | docker exec -i "$name" sh -c "$2"; }
fail() { echo "FAILED: $*" >&2; exit 1; }
# One value out of the service's status: `status_field .update.last?.ok`.
status_field() { in_box sh -c 'botkins status --json 2>/dev/null' | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const v=JSON.parse(s);const x=eval("v"+process.argv[1]);console.log(x===undefined||x===null?"":x)}catch{console.log("")}})' "$1"; }
# The unit starts what `current` leads to, so an update writes no new one.
starts() {
  in_box grep -q "^ExecStart=/opt/botkins/current/bin/botkins " /etc/systemd/system/botkins.service || fail "The unit does not start the version in use."
  in_box readlink -f /opt/botkins/current | grep -q "/botkins-terminal-$1-linux-" || fail "The version in use is not $1."
}
running_on() {
  for _ in $(seq 1 60); do
    if [ "$(in_box systemctl is-active botkins 2>/dev/null || true)" = active ] && [ "$(status_field .version)" = "$1" ]; then
      echo "Running: Botkins $1"
      return 0
    fi
    sleep 2
  done
  box 'systemctl status botkins --no-pager -l | tail -n 15' || true
  fail "The service is not running on Botkins $1."
}
latest() { printf '%s\n' "$1" > "$work/release/latest"; }
update_as_a_phone_would() {
  local before state
  before=$(in_box systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)
  printf '$ (as botkins) botkins update\n'
  in_box runuser -u botkins -- botkins update || fail "The service did not take the request for an update."
  for _ in $(seq 1 60); do [ "$(in_box systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)" != "$before" ] && break; sleep 2; done
  [ "$(in_box systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)" != "$before" ] || fail "The update job never started."
  for _ in $(seq 1 200); do
    state=$(in_box systemctl show botkins-update.service -p ActiveState --value)
    [ "$state" = activating ] || [ "$state" = active ] || break
    sleep 3
  done
  box 'journalctl -u botkins-update.service --no-pager -o cat -n 9; systemctl show botkins-update.service -p Result'
  in_box test ! -e /var/lib/botkins/run/update-requested || fail "The service's request is still there after the job ran."
}
chats() {
  local reply
  reply=$(in_box botkins chat Nova -m "$1") || fail "The bot could not be chatted with."
  printf '%s\n' "$reply"
  case $reply in *"stand-in model"*) ;; *) fail "The bot did not answer." ;; esac
}
doctor() {
  in_box botkins doctor > "$work/doctor.txt" || true
  grep -E "^(FAIL|Nothing needs|[0-9]+ thing)" "$work/doctor.txt" || true
  grep -q "^FAIL" "$work/doctor.txt" && fail "Doctor found something wrong." || true
}

step "Build the release tarball, make versions B and C from it, and sign all three with a key made for this run"
[ -n "$arch" ] || arch=$(docker version --format '{{.Server.Arch}}')
case $arch in
  arm64|aarch64) target=linux-arm64 platform=linux/arm64 ;;
  x64|amd64|x86_64) target=linux-x64 platform=linux/amd64 ;;
  *) fail "Unknown architecture: $arch." ;;
esac
mkdir -p "$work/build" "$work/release"
(cd "$desktop" && node scripts/package-terminal.mjs --only "$target" --out "$work/build" | tail -n 1)
mkdir -m 700 "$work/gnupg"
export GNUPGHOME=$work/gnupg
gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key "Botkins e2e test key <e2e@example.invalid>" ed25519 sign 1d 2>/dev/null
fingerprint=$(gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')
gpg --batch --yes --armor --output "$work/key.asc" --export "$fingerprint"
# As long as the project's own address, which it stands in for inside the built programs.
mirror_host=releases.mirror.example.test
base=http://$mirror_host:$port_release
node "$here/rust-versions.mjs" --tarball "$work"/build/botkins-terminal-*-"$target".tar.gz --out "$work/release" --mirror "$base" --key "$work/key.asc" --fingerprint "$fingerprint" | tee "$work/versions.txt"
a=$(awk '$1 == "A" { print $2 }' "$work/versions.txt")
b=$(awk '$1 == "B" { print $2 }' "$work/versions.txt")
c=$(awk '$1 == "C" { print $2 }' "$work/versions.txt")
[ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] || fail "The versions were not made."
for version in "$a" "$b" "$c"; do
  release=$work/release/v$version
  cp "$work/build/install.sh" "$release/install.sh"
  cp "$work/key.asc" "$release/botkins-release.asc"
  (cd "$release" && shasum -a 256 botkins-terminal-*.tar.gz > SHA256SUMS)
  gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$release/SHA256SUMS.asc" "$release/SHA256SUMS"
done
unset GNUPGHOME
latest "$a"
node "$here/mirror.mjs" "$work/release" "$port_release" 0.0.0.0 > "$work/http.log" 2>&1 &
server_pid=$!
node "$here/model.mjs" "$port_model" > "$work/model.log" 2>&1 &
model_pid=$!

step "A clean Debian container with systemd, and version A ($a) installed by the installer"
docker build -q --platform "$platform" -t "$image:${target#linux-}" "$here" >/dev/null
docker run -d --name "$name" --platform "$platform" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock --tmpfs /tmp --add-host host.docker.internal:host-gateway --add-host "$mirror_host:host-gateway" "$image:${target#linux-}" >/dev/null
for _ in $(seq 1 60); do [ "$(in_box systemctl is-system-running 2>/dev/null || true)" = running ] && break; sleep 1; done
in_box sh -c 'mkdir -p /etc/systemd/system/botkins.service.d && printf "[Service]\nEnvironment=DO_NOT_TRACK=1\n" > /etc/systemd/system/botkins.service.d/e2e.conf'
box "curl -fsSL $base/releases/download/v$a/install.sh | sh -s -- --release-url $base/releases/download --version $a --release-fingerprint $fingerprint" | tail -n 6
running_on "$a"
box "botkins relay off && botkins config set updates.auto false"
here_ip=$(in_box getent ahostsv4 host.docker.internal | awk '{ print $1; exit }')
box "botkins providers set openai-api --base-url http://$here_ip:$port_model/v1 --api completions --model botkins-test-model=completions --yes"
box_in "made-up-provider-key" 'botkins providers login openai-api'
box "botkins bots add Nova --role Editor --instructions 'Be brief.' --model openai-api/botkins-test-model"
chats "Hello on A"
doctor
box 'sha256sum /etc/botkins/host.key | cut -c1-16' | tee "$work/key.first"

step "A installs B, asked for as a phone asks"
latest "$b"
update_as_a_phone_would
[ "$(in_box systemctl show botkins-update.service -p Result --value)" = success ] || fail "The update job ended badly."
running_on "$b"
echo "The last install, as the service tells a phone: from $(status_field '.update.last?.from') to $(status_field '.update.last?.to'), ok: $(status_field '.update.last?.ok') $(status_field '.update.last?.message')"
[ "$(status_field '.update.last?.ok')" = true ] && [ "$(status_field '.update.last?.to')" = "$b" ] || fail "The service does not say that the install of B went well."
box 'grep "^ExecStart=" /etc/systemd/system/botkins.service; ls /opt/botkins'
starts "$b"
chats "Hello on B"
doctor
box 'sha256sum /etc/botkins/host.key | cut -c1-16' | tee "$work/key.now"
cmp -s "$work/key.first" "$work/key.now" || fail "The host key changed."

step "B installs C: C doesn't stay up, so B is put back"
latest "$c"
update_as_a_phone_would
[ "$(in_box systemctl show botkins-update.service -p Result --value)" != success ] || fail "The update to C did not fail."
running_on "$b"
echo "The last install, as the service tells a phone: ok: $(status_field '.update.last?.ok'). $(status_field '.update.last?.message')"
[ "$(status_field '.update.last?.ok')" = false ] || fail "The service does not say that the install of C failed."
status_field '.update.last?.message' | grep -q "Botkins $b was put back" || fail "The service does not say that B was put back."
box 'grep "^ExecStart=" /etc/systemd/system/botkins.service; ls /opt/botkins; systemctl is-active botkins-update.path'
starts "$b"
in_box sh -c "test ! -e /opt/botkins/botkins-terminal-$c-linux-*" || fail "C is still on disk."
chats "Hello on B again"
doctor

step "No secret in the journal"
[ "$(in_box sh -c 'journalctl --no-pager | grep -c "made-up-provider-key" || true')" = 0 ] || fail "A secret is in the journal."
echo "none"

echo
echo "UPDATE: PASSED"
