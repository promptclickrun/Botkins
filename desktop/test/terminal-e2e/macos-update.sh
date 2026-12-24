#!/usr/bin/env bash
# The Rust terminal host updates itself on macOS, as a LaunchAgent, when the new version's job file
# differs. For GitHub's Macs only.
#
# For one person's service the updater is a process the service itself starts, outside its own group
# of processes. When the new version's job file differs, that updater has launchd take the job out
# and load it again (`botkins service refresh`), which ends the service that started it. This run
# shows that the updater lives through that and finishes.
#
# The update is asked of the running service the way a paired phone asks (the service's own
# `update.install`), with the three versions test/terminal-e2e/rust-versions.mjs makes of one built
# release:
#
#   A   this checkout, installed with the real installer, with a job file of an earlier shape
#   B   A under a higher version, whose job file has one setting more
#   C   B under a higher version, whose job file has one more again, with a host that ends at once
#
# A installs B: B's job file is loaded, the service runs B, its data is there and a bot answers.
# B installs C: C doesn't stay up, so B is put back, under B's job file, and the service says so.
#
# The releases are this run's own: a mirror on this computer, signed with a key made for this run.
# The three versions name that mirror and that key where the programs name GitHub and the Botkins
# release key, and are otherwise the programs as built. B's programs are a second build of this
# checkout that says it is B (<folder>/later/): on a Mac the version can't be changed afterwards.
#
#   test/terminal-e2e/macos-update.sh <folder with the built release>
#
# Needs Node.js 24 (for the stand-ins) and GnuPG.
set -euo pipefail
. "$(dirname "$0")/macos-lib.sh"

# Asks the running service to install the latest release: what a paired phone's request comes to.
ask_the_service() {
  printf '$ (the service'"'"'s own call, as a phone makes it) update.install\n'
  curl -sS --max-time 180 --unix-socket "$root/run/botkins.sock" -H 'Content-Type: application/json' -d '{"method":"update.install","args":[]}' http://localhost/v1/call > "$work/asked.json" || fail "The service did not take the request for an update."
  [ "$(json .ok < "$work/asked.json")" = true ] || { cat "$work/asked.json" >&2; fail "The service refused the request for an update."; }
  echo "  the service says: $(json .value.status < "$work/asked.json"), latest $(json .value.latest < "$work/asked.json")"
}
# Waits for the record of an install to <$1> that ended <$2>, as the service tells a phone.
record_of() {
  for _ in $(seq 1 150); do
    if [ "$(status_field '.update.last?.to')" = "$1" ] && [ "$(status_field '.update.last?.ok')" = "$2" ]; then return 0; fi
    sleep 2
  done
  fail "The service has no record of an install to Botkins $1 that ended ok: $2 (it says: to '$(status_field '.update.last?.to')', ok '$(status_field '.update.last?.ok')', $(status_field '.update.message'))."
}
job_state() { launchctl print "$job" | grep -E "^\s*(state|pid|runs|spawn type|exit timeout) =" | sed 's/^[[:space:]]*/  /'; }
job_path() { plutil -extract EnvironmentVariables.PATH raw "$1"; }
service_files_are_this_versions() {
  bk doctor > "$work/doctor.txt" 2>&1 || true
  grep -A1 "Service file" "$work/doctor.txt" || true
  grep -q "^ok .*Service files" "$work/doctor.txt" || fail "Doctor does not say that the job file is this version's."
}

[ -x "$built/later/botkins-host" ] || { echo "There is no second build that says the next version: the workflow puts it in $built/later." >&2; exit 2; }
step "Versions B and C made from the built release, and all three signed with a key made for this run"
sw_vers | tr '\n' ' '; echo
start_mirror
start_model
make_key
"$node" "$here/rust-versions.mjs" --tarball "$tarball" --out "$work/release" --mirror "$mirror" --key "$work/key.asc" --fingerprint "$fingerprint" --older-job --later "$built/later" | tee "$work/versions.txt"
a=$(awk '$1 == "A" { print $2 }' "$work/versions.txt")
b=$(awk '$1 == "B" { print $2 }' "$work/versions.txt")
c=$(awk '$1 == "C" { print $2 }' "$work/versions.txt")
[ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] || fail "The versions were not made."
for release in "$a" "$b" "$c"; do sign_release "$release"; done
latest "$a"

step "Version A ($a), installed by the installer, with a provider, a bot and a paired phone"
quiet_session
install_release "$a" "$fingerprint" | tail -n 6
running_on "$a"
run relay off
run config set updates.auto false
provider_and_bot
chats "Hello on A"
pair_phone "$work/pairing.json" "Hello on A, from the phone"
! grep -q "<key>ProcessType</key>" "$plist" || fail "A's job file is not of the earlier shape."
cp "$plist" "$work/job-a.plist"

step "A installs B, asked as a phone asks: B's job file is loaded again, and the updater lives to finish"
first=$(pid_of)
latest "$b"
ask_the_service
record_of "$b" true
running_on "$b"
echo "The last install, as the service tells a phone: from $(status_field '.update.last?.from') to $(status_field '.update.last?.to'), ok: $(status_field '.update.last?.ok') $(status_field '.update.last?.message')"
[ -z "$(status_field '.update.last?.message')" ] || fail "The install of B had something to say, and should have had nothing."
echo "pid $first → $(pid_of)"
[ "$(pid_of)" != "$first" ] || fail "The service was not started again."
job_state
# B's job file is A's with the one setting B writes and A didn't: the folder, the command and the PATH chosen at install are kept.
diff <(grep -v '<!--' "$work/job-a.plist") <(grep -v '<!--' "$plist") > "$work/job.diff" || true
cat "$work/job.diff"
[ "$(grep -c '^>' "$work/job.diff")" = 2 ] && ! grep -q '^<' "$work/job.diff" && grep -q '^>.*<key>ProcessType</key>' "$work/job.diff" || fail "The job file is not B's, with what was chosen at install kept."
[ "$(job_path "$plist")" = "$(job_path "$work/job-a.plist")" ] || fail "The PATH chosen at install was not kept."
cmp "$plist.bak" "$work/job-a.plist" || fail "No copy of the job file that was replaced was kept."
service_files_are_this_versions
cp "$plist" "$work/job-b.plist"
run bots list
chats "Hello on B"
phone_chats "$work/pairing.json" "Hello on B, from the phone"
announced_once

step "B installs C, whose host ends as soon as it starts: B is put back, under B's job file, and says so"
latest "$c"
ask_the_service
record_of "$c" false
running_on "$b"
echo "The last install, as the service tells a phone: ok: $(status_field '.update.last?.ok'). $(status_field '.update.last?.message')"
status_field '.update.last?.message' | grep -q "Botkins $b was put back" || fail "The service does not say that B was put back."
job_state
cmp "$plist" "$work/job-b.plist" || fail "The job file is not B's, byte for byte."
[ "$(basename "$(readlink "$prefix/current")")" = "botkins-terminal-$b-macos-arm64" ] || fail "\`current\` is not B."
[ ! -e "$prefix/botkins-terminal-$c-macos-arm64" ] || fail "C is still on disk."
ls "$prefix"
service_files_are_this_versions
chats "Hello on B again"
phone_chats "$work/pairing.json" "Hello on B again, from the phone"
announced_once

step "No secret in the logs"
cat "$root"/logs/*.log > "$work/all-logs.txt"
wc -l < "$work/all-logs.txt"
! grep -qE "botkins://pair|made-up-provider-key" "$work/all-logs.txt" || fail "A secret is in the log."

step "Uninstall"
uninstall

echo
echo "MACOS UPDATE END TO END: PASSED"
