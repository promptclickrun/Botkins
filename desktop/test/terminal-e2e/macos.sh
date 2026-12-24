#!/usr/bin/env bash
# The packaged Rust terminal host on macOS, end to end, as a LaunchAgent. For GitHub's Macs only.
#
# The release as it was built is served from a mirror on this computer, signed with a key made for
# this run, and the real installer installs it for this user. Then what a person would do: the key is
# in the login keychain, a provider is set up by a key (a stand-in model), a bot chats in the
# terminal, a phone pairs on the local network, the service is restarted, killed, stopped and
# started, its job file goes stale and is written anew, it is installed again over itself, and it is
# uninstalled and installed once more on the data it left.
#
#   test/terminal-e2e/macos.sh <folder with the built release>
#
# Needs Node.js 24 (for the stand-ins), GnuPG and Xcode's lldb (which reads a process's limit of open
# files: macOS has no file that says it).
set -euo pipefail
. "$(dirname "$0")/macos-lib.sh"

# The programs of Botkins among the processes of the job.
botkins_processes() {
  for pid in $(job_processes); do
    case $(ps -o comm= -p "$pid" 2>/dev/null) in */botkins | */botkins-host | */bk-exec) echo "$pid" ;; esac
  done
}
# The limit of open files a running process has now, asked of the process itself.
limit_of() {
  sudo lldb --batch -p "$1" -o 'expr -- (int)getdtablesize()' -o detach > "$work/lldb.txt" 2>&1 || true
  sed -n 's/^(int) \$0 = \([0-9]*\)$/\1/p' "$work/lldb.txt"
}
open_of() { lsof -n -P -p "$1" 2>/dev/null | awk '$4 ~ /^[0-9]/' | wc -l | tr -d ' '; }
files_table() {
  for pid in $(botkins_processes); do
    printf '%s open  pid %s  %s\n' "$(open_of "$pid")" "$pid" "$(ps -o command= -p "$pid" | sed "s|$HOME|~|g" | cut -c1-80)"
  done
}

step "This computer"
sw_vers | tr '\n' ' '; echo; uname -m; "$node" --version

step "A release of this run: the built files, signed with a key made now, on a mirror here"
start_mirror
start_model
make_key
mkdir -p "$work/release/v$version"
cp "$tarball" "$work/release/v$version/"
sign_release "$version"
latest "$version"
ls -l "$work/release/v$version" | awk 'NR > 1 { print $5, $9 }'

step "The installer refuses a release that isn't signed by the key it expects"
curl -fsSL "$mirror/releases/download/v$version/install.sh" > "$work/install.sh"
if PATH=$(tools_only) sh "$work/install.sh" --release-url "$mirror/releases/download" --version "$version" > "$work/refused.txt" 2>&1; then
  fail "The installer took a release signed by another key."
fi
tail -n 2 "$work/refused.txt"
grep -q "The release key is not the expected one" "$work/refused.txt" || fail "The installer refused for another reason."
[ ! -e "$prefix" ] && [ ! -e "$plist" ] || fail "Something was installed from a release with the wrong key."

step "Install for this user, with no Node.js on the PATH (the test key is named on purpose, as a mirror's own would be)"
quiet_session
install_release "$version" "$fingerprint" | tee "$work/install.txt"
grep -q "The release's signature is good." "$work/install.txt" || fail "The installer did not check the signature."
! grep -q "for Botkins alone" "$work/install.txt" || fail "The installer downloaded Node.js."
[ -e "$plist" ] || fail "No LaunchAgent was installed."
grep -q "<string>$prefix/current/bin/botkins</string>" "$plist" || fail "The service is not started through \`current\`."
running_on "$version"
run relay off
run config set updates.auto false

step "The service runs as a LaunchAgent, and its host key is in the login keychain"
run status
run service status
launchctl print "$job" | grep -E "^\s*(state|pid|program|runs) =" | sed 's/^[[:space:]]*/  /'
[ "$(status_field .secrets.source)" = keychain ] || fail "The host key is not in the keychain: $(status_field .secrets.source)."
account=host-key-$(printf '%s' "$(cd "$root/data" && pwd -P)" | shasum -a 256 | cut -c1-16)
security find-generic-password -s "Botkins Terminal Host" -a "$account" >/dev/null || fail "The login keychain holds no key for this data folder."
[ ! -e "$root/data/host.key" ] || fail "The host key is in the data folder."

step "A provider is set up by a key (a stand-in on this computer), a bot is made, and it answers in the terminal"
provider_and_bot
run providers list
chats "Say hello from the terminal"

step "A phone pairs on the local network, and the reply streams to it"
pair_phone "$work/pairing.json" "Hello over the local network"
run devices list

step "Only its owner can read what it keeps"
stat -f "%Sp %N" "$root" "$root/run/botkins.sock" "$root/config.json" "$root/data/vault.json" "$root/data/link/link.json" | sed "s|$HOME|~|"
[ "$(stat -f %Lp "$root")" = 700 ] || fail "The data folder is not owner-only."
[ "$(stat -f %Lp "$root/run/botkins.sock")" = 600 ] || fail "The control socket is not owner-only."
open_to_others=$(find "$root/config.json" "$root/data" "$root/logs" -maxdepth 2 -type f \( -name '*.json' -o -name '*.db' -o -name '*.db-wal' -o -name '*.db-shm' -o -name '*.sqlite' -o -name '*.log' \) -perm +077)
[ -z "$open_to_others" ] || { printf '%s\n' "$open_to_others" | sed "s|$HOME|~|" >&2; fail "Others are given rights to these files."; }
echo "every database, record and log: its owner's alone"

step "No Node.js: the host is a program of its own, and the job can't even find one"
[ ! -e "$prefix/node" ] || fail "The installer added Node.js."
path=$(plutil -extract EnvironmentVariables.PATH raw "$plist")
echo "PATH of the job: $path" | sed "s|$work|<work>|"
(IFS=:; for dir in $path; do [ ! -x "$dir/node" ] || exit 1; done) || fail "The job can find a Node.js."
! runs_node || fail "The service runs Node.js."

step "Restart: launchd starts it again, and the paired phone finds everything as it was"
before=$(pid_of)
run service restart --yes
new_process "$before" "The service did not come back after a restart."
running_on "$version"
phone_chats "$work/pairing.json" "Still there after a restart?"
announced_once

step "A process that is killed (kill -9) is started again by launchd"
before=$(pid_of)
kill -9 "$before"
new_process "$before" "launchd did not start the service again."
running_on "$version"
phone_chats "$work/pairing.json" "Still there after being killed?"
announced_once

step "Stopped on purpose, it leaves and stays stopped; started, it comes back"
before=$(pid_of)
run service stop --yes
gone || fail "The service's processes were still there 30 seconds after it was stopped."
sleep 15
if bk status >/dev/null 2>&1; then fail "The service came back after it was stopped on purpose."; fi
launchctl print "$job" 2>&1 | grep -E "^\s*(state|runs|last exit code) =" | sed 's/^[[:space:]]*/  /' || true
run status || true
run service start
running_on "$version"
phone_chats "$work/pairing.json" "Still there after stop and start?"
announced_once

step "A job file from an earlier version: doctor says so, and refresh writes this version's and loads it"
cp "$plist" "$work/job-fresh.plist"
# One setting of today's is taken out, as if a version before had written the file.
sed '/<key>ThrottleInterval<\/key>/{N;d;}' "$work/job-fresh.plist" > "$plist"
! cmp -s "$plist" "$work/job-fresh.plist" || fail "The older job file is not different."
bk doctor > "$work/doctor.txt" 2>&1 || true
grep -A1 "Service file" "$work/doctor.txt" || true
grep -q "^FAIL .*Service files" "$work/doctor.txt" || fail "Doctor did not say that the job file is stale."
! bk service refresh --check > /dev/null 2>&1 || fail "refresh --check did not say that the job file is stale."
before=$(pid_of)
run service refresh
cmp "$plist" "$work/job-fresh.plist" || fail "refresh did not write this version's job file."
new_process "$before" "launchd did not load the job again."
running_on "$version"
run service refresh
bk doctor > "$work/doctor.txt" 2>&1 || true
grep -A1 "Service file" "$work/doctor.txt" || true
grep -q "^ok .*Service files" "$work/doctor.txt" || fail "Doctor did not say that the job file is this version's."
phone_chats "$work/pairing.json" "Still there after the job was loaded again?"

step "Installing again over the running service is safe"
before=$(pid_of)
install_release "$version" "$fingerprint" | tee "$work/again.txt"
new_process "$before" "The service was not started again by the second install."
running_on "$version"
run bots list
phone_chats "$work/pairing.json" "Still there after installing again?"
announced_once

step "Each process raised its limit of open files (a LaunchAgent starts with 256), and open files don't grow"
default=$(launchctl limit maxfiles | awk '{ print $2 }')
echo "launchd gives a process $default open files"
pids=$(botkins_processes)
[ "$(printf '%s\n' "$pids" | grep -c .)" -ge 4 ] || { job_processes; fail "The service's processes (the supervisor and its three roles) were not found."; }
for pid in $pids; do
  most=$(limit_of "$pid")
  [ -n "$most" ] || { cat "$work/lldb.txt" >&2; fail "The limit of process $pid could not be read."; }
  echo "pid $pid may open $most files  $(ps -o command= -p "$pid" | sed "s|$HOME|~|g" | cut -c1-80)"
  [ "$most" -gt "$default" ] || fail "A process of the service did not raise its limit of open files."
done
# lldb stops a process to ask it. A process it left stopped would hear nothing from then on, and the steps
# after this one are about Botkins, not about the debugger: so each one's state is shown, and one that is
# still stopped is let go on.
sleep 2
for pid in $pids; do
  state=$(ps -o stat= -p "$pid" | tr -d ' ')
  echo "pid $pid after lldb let go: state ${state:-gone}"
  case $state in T*) echo "lldb left pid $pid stopped: letting it go on"; kill -CONT "$pid" ;; esac
done
sleep 10
files_table | tee "$work/files-before.txt"
sleep 120
echo "two minutes later:"
files_table | tee "$work/files-after.txt"
all_before=$(awk '{ all += $1 } END { print all }' "$work/files-before.txt")
all_after=$(awk '{ all += $1 } END { print all }' "$work/files-after.txt")
echo "open files of the service: $all_before, then $all_after"
[ "$all_after" -lt $((all_before + 40)) ] || fail "The service keeps more and more files open."

step "No secret in the logs"
bk logs -n 2000 > "$work/all-logs.txt" 2>&1 || true
cat "$root"/logs/*.log >> "$work/all-logs.txt"
wc -l < "$work/all-logs.txt"
! grep -qE "botkins://pair|made-up-provider-key" "$work/all-logs.txt" || fail "A secret is in the log."

step "Doctor"
bk doctor | tee "$work/doctor.txt" || true
grep -q "^ok .*A bot's shell: Finds .botkins. at .*reaches this service" "$work/doctor.txt" || fail "A bot's shell does not find the botkins command, or it does not reach the service."
! grep -q "^FAIL" "$work/doctor.txt" || fail "Doctor found something wrong."

step "Uninstall: the job goes and the data stays"
uninstall
[ -e "$root/data/vault.json" ] && [ -e "$root/data/link/link.json" ] || fail "The data went with the service."
run service install --user
running_on "$version"
run bots list | grep -q Nova || fail "The bot is not there after installing again."
phone_chats "$work/pairing.json" "Still there after uninstall and install?"
uninstall

echo
echo "MACOS END TO END: PASSED"
