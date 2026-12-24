#!/usr/bin/env bash
# The move everybody with a terminal host on a Mac makes: from the published 0.18.2, which holds the
# JavaScript host, to this checkout's Rust release, and back. For GitHub's Macs only.
#
# 0.18.2 is the file the public release holds, its signature checked with the project's own release
# key, installed by its own install.sh. It is given what a person has: bots, chats, a paired phone,
# saved credentials, a project with a todo, a note and a task, a routine, a wiki page and settings.
# Then:
#
#   1  an update to a version that can't start is started from the running service: 0.18.2 is put back
#   2  `botkins update` takes it to the Rust release; all of it is there and used, and the copy of
#      the data that the first start makes is whole
#   3  `botkins update --back` goes back to 0.18.2: everything is there, with what was made on the
#      Rust host, automatic updates are off and 0.18.2 stays
#   4  `botkins update` takes it to the Rust release once more
#
# In the installed 0.18.2 only four files are changed, so that it takes its releases from a mirror
# on this computer and trusts a key made for this run: the address it asks, the release key and its
# fingerprint. The log says which bytes. The Rust release names the same mirror and, so that the way
# back checks the published 0.18.2 with the real signature, keeps the project's own key.
#
#   test/terminal-e2e/macos-move.sh <folder with the built release>
#
# Needs Node.js 24 (for the stand-ins) and GnuPG.
set -euo pipefail
. "$(dirname "$0")/macos-lib.sh"

OLD=0.18.2
REAL_KEY=366DD24D230E9F6BAE3EDE0AEB0AB1B21A7BAA7E
REPO_PAGE=https://github.com/promptclickrun/Botkins
API_PAGE=https://api.github.com/repos/promptclickrun/Botkins
old_name=botkins-terminal-$OLD-macos-arm64
# The files of an installed 0.18.2 that name where releases come from, and whose key signs them.
PATCHED="desktop/updates.mjs desktop/terminal/update-install.mjs desktop/linux-service/botkins-update-helper.mjs desktop/linux-service/botkins-release.asc"

manifest() { (cd "$1" && find . -type f -print0 | xargs -0 shasum -a 256 | sort -k 2); }
# Points the installed 0.18.2 at the mirror and at this run's key, and says each byte that changed.
trust_run() {
  local folder file
  folder=$(cd "$prefix/current" && pwd -P)
  manifest "$folder" > "$work/manifest.before"
  for file in $PATCHED; do mkdir -p "$work/before/$(dirname "$file")"; cp "$folder/$file" "$work/before/$file"; done
  sed -i '' "s|$REPO_PAGE|$mirror|g" "$folder/desktop/updates.mjs" "$folder/desktop/terminal/update-install.mjs"
  # The second way 0.18.2 asks what the latest release is, as long again, leads nowhere on the mirror.
  sed -i '' "s|$API_PAGE|$mirror/no-api-xx|g" "$folder/desktop/updates.mjs"
  sed -i '' "s/$REAL_KEY/$fingerprint/" "$folder/desktop/linux-service/botkins-update-helper.mjs"
  cp "$work/key.asc" "$folder/desktop/linux-service/botkins-release.asc"
  for file in $PATCHED; do
    case $file in
      *.asc) echo "$file: the project's public release key, replaced with this run's public key" ;;
      *)
        # What stands there now is as long as what stood there, so the bytes can be counted and placed.
        [ "$(wc -c < "$work/before/$file")" = "$(wc -c < "$folder/$file")" ] || fail "$file changed its length."
        cmp -l "$work/before/$file" "$folder/$file" > "$work/bytes.txt" || true
        echo "$file: $(wc -l < "$work/bytes.txt" | tr -d ' ') bytes differ, the first at byte $(awk '{ print $1; exit }' "$work/bytes.txt")"
        diff "$work/before/$file" "$folder/$file" | sed "s|$mirror|<mirror>|g; s|$fingerprint|<this run's fingerprint>|g" || true ;;
    esac
  done
  manifest "$folder" > "$work/manifest.after"
  diff "$work/manifest.before" "$work/manifest.after" | awk '/^>/ { print substr($3, 3) }' | sort > "$work/changed.txt" || true
  printf '%s\n' $PATCHED | sort | cmp - "$work/changed.txt" || { cat "$work/changed.txt"; fail "Other files than the four were changed."; }
}

# The service is the JavaScript one (0.18.2) or the Rust one, which runs no Node.js at all.
runs_javascript() { case $(ps -o command= -p "$(job_pid)") in *cli/botkins.mjs*) ;; *) return 1 ;; esac; }
runs_rust() { case $(ps -o comm= -p "$(job_pid)") in */botkins-host) ;; *) return 1 ;; esac; ! runs_node; }

# What the command line says the host holds, one file for each list.
one() {
  local file=$1
  shift
  bk "$@" --json > "$snapshot_out/$file.json" || fail "botkins $* failed."
}
snapshot() {
  local id
  snapshot_out=$work/snap/$1
  rm -rf "$snapshot_out"
  mkdir -p "$snapshot_out"
  one bots bots list
  one chats chats list
  for id in $("$node" -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log((Array.isArray(v)?v:v.chats).map(c=>c.id).join(" "))' "$snapshot_out/chats.json"); do
    one "messages-$id" chats messages "$id"
  done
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
  bk wiki show about-the-site > "$snapshot_out/page.txt" || fail "The wiki page could not be read."
  "$node" -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],JSON.stringify({text:fs.readFileSync(process.argv[1],"utf8")}))' "$snapshot_out/page.txt" "$snapshot_out/page.json"
}
# same <earlier> <later> [--added] [--hosts] [--changed <path>]
same() { "$node" "$here/move-state.mjs" "$work/snap/$1" "$work/snap/$2" "${@:3}" || fail "The host does not hold the same ($1 → $2)."; }
in_snapshot() { grep -rqF -- "$2" "$work/snap/$1" || fail "\"$2\" is not there ($1)."; echo "there: \"$2\""; }

fill() {
  local url
  provider_and_bot
  bk bots add Kit --role Helper --instructions "Be kind." --model openai-api/botkins-test-model
  chats "Said before the update"
  bk chat Nova --new -m "A second chat, about the site" > /dev/null || fail "The second chat failed."
  pair_phone "$work/pairing.json" "Hello from the phone"
  bk devices rename "Fixture phone" "Kitchen phone"
  bk devices set-person "Kitchen phone" Sam
  printf 'made-up-token-1' | bk credentials save "Build token"
  printf 'made-up-password' | bk credentials save "Site login" --kind login --username sam --website https://example.invalid
  bk projects add --name Site --description "The site"
  bk todos add Site "Pick the colors"
  bk notes add Site "We use plain HTML" --kind decision
  bk tasks add "Write the release notes" --bot Nova --project Site
  bk routines add "Morning check" --bot Nova --prompt "Say good morning" --cadence daily --at 07:00 --yes
  bk routines pause "Morning check"
  bk wiki add About the site
  bk preferences set appearance.theme dark
  bk preferences set timezones.home Europe/Berlin
  # What happens by itself after a chat (its title, for one) ends before the host is looked at.
  sleep 20
}

# The databases and settings files the host holds now, and how many rows each table of them has.
note_data() {
  local db table
  (cd "$root/data" && find . -maxdepth 1 -type f \( -name '*.db' -o -name '*.sqlite' -o -name '*.json' \) | sed 's|^\./||' && echo link/link.json && echo ../config.json) > "$work/files.before"
  : > "$work/rows.before"
  for db in "$root"/data/*.db "$root"/data/*.sqlite; do
    [ -f "$db" ] || continue
    # Full-text search keeps its own tables, which it rearranges as it likes.
    for table in $(sqlite3 -readonly "$db" "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '%fts%'"); do
      echo "$(basename "$db") $table $(sqlite3 -readonly "$db" "select count(*) from \"$table\"")" >> "$work/rows.before"
    done
  done
  echo "$(wc -l < "$work/files.before" | tr -d ' ') files and $(wc -l < "$work/rows.before" | tr -d ' ') tables noted"
}
# The copy the Rust host made of the data when it first opened it holds all of what was noted.
copy_is_whole() {
  local copy file db table count got
  for _ in $(seq 1 120); do [ "$(json .copy < "$root/data/moved-from.json")" != saving ] && break; sleep 1; done
  cat "$root/data/moved-from.json"; echo
  [ "$(json .copy < "$root/data/moved-from.json")" = saved ] || fail "No copy of the data was saved."
  [ "$(json .from < "$root/data/moved-from.json")" = "$OLD" ] && [ "$(json .to < "$root/data/moved-from.json")" = "$new" ] || fail "The record of the move does not say from $OLD to $new."
  copy=$(ls -d "$root/data/before-preview/$OLD-"*)
  [ "$(printf '%s\n' "$copy" | wc -l | tr -d ' ')" = 1 ] || fail "There is not exactly one copy from $OLD."
  [ "$(stat -f %Lp "$copy")" = 700 ] || fail "The copy is not its owner's alone."
  ls "$copy" | tr '\n' ' '; echo
  while read -r file; do [ -f "$copy/$(basename "$file")" ] || fail "$file is not in the copy."; done < "$work/files.before"
  for db in "$copy"/*.db "$copy"/*.sqlite; do
    [ -f "$db" ] || continue
    [ "$(sqlite3 "$db" 'pragma integrity_check')" = ok ] || fail "$(basename "$db") in the copy is damaged."
  done
  while read -r db table count; do
    got=$(sqlite3 "$copy/$db" "select count(*) from \"$table\"")
    [ "$got" -ge "$count" ] || fail "The copy of $db has $got rows in $table; there were $count."
  done < "$work/rows.before"
  for db in "$copy"/*.db "$copy"/*.sqlite; do [ ! -f "$db" ] || sqlite3 "$db" .dump; done > "$work/copy.dump"
  grep -q "Said before the update" "$work/copy.dump" || fail "The copy holds no chat of before."
  cmp "$copy/link.json" "$root/data/link/link.json" >/dev/null 2>&1 || echo "(link.json has moved on since the copy, as it does)"
  echo "the copy is whole: $(wc -l < "$work/files.before" | tr -d ' ') files, and every table with at least its rows"
}

step "The published $OLD, downloaded from the public release, and its signature checked with the project's release key"
start_mirror
start_model
make_key
release=$work/release/v$OLD
mkdir -p "$release" "$work/verify"
chmod 700 "$work/verify"
for file in "$old_name.tar.gz" SHA256SUMS SHA256SUMS.asc botkins-release.asc install.sh; do
  curl -fsSL --retry 3 -o "$release/$file" "$REPO_PAGE/releases/download/v$OLD/$file" || fail "$file of $OLD could not be downloaded."
done
gpg --batch --quiet --homedir "$work/verify" --dearmor --output "$work/verify/release.gpg" "$desktop/desktop/linux-service/botkins-release.asc"
gpgv --homedir "$work/verify" --status-fd 1 --keyring "$work/verify/release.gpg" "$release/SHA256SUMS.asc" "$release/SHA256SUMS" 2>/dev/null > "$work/verify/status" || fail "The signature of $OLD is bad."
grep -q "^\[GNUPG:\] VALIDSIG $REAL_KEY " "$work/verify/status" || fail "$OLD is not signed by the release key."
(cd "$release" && grep "  $old_name.tar.gz\$" SHA256SUMS | shasum -a 256 -c -) || fail "$OLD does not match its checksum."

step "The new version: the Rust release built from this checkout, and one like it that can't start"
"$node" "$here/rust-versions.mjs" --tarball "$tarball" --out "$work/release" --mirror "$mirror" --key "$desktop/desktop/linux-service/botkins-release.asc" --fingerprint "$REAL_KEY" | tee "$work/versions.txt"
new=$(awk '$1 == "A" { print $2 }' "$work/versions.txt")
broken=$(awk '$1 == "C" { print $2 }' "$work/versions.txt")
[ -n "$new" ] && [ -n "$broken" ] && [ "$new" != "$OLD" ] || fail "The versions were not made."
sign_release "$new"
sign_release "$broken"

step "Botkins $OLD, installed by its own install.sh, which checks the real signature (no Node.js on the PATH)"
latest "$OLD"
quiet_session
curl -fsSL "$mirror/releases/download/v$OLD/install.sh" > "$work/install.sh"
PATH=$(tools_only) sh "$work/install.sh" --release-url "$mirror/releases/download" --version "$OLD" | tee "$work/install.txt"
grep -q "The release's signature is good." "$work/install.txt" || fail "The installer did not check the signature."
running_on "$OLD"
runs_javascript || fail "$OLD is not the JavaScript host."
manifest "$(cd "$prefix/current" && pwd -P)" > "$work/manifest.published"

step "In it, only the address it asks and the release key change (and the key's fingerprint)"
trust_run
run service restart --yes
running_on "$OLD"
run relay off
run config set updates.auto false

step "It is given what a person has"
fill
snapshot 1-old
run status

step "1. An update to a version that can't start, started from the running service: $OLD is put back"
latest "$broken"
cp "$plist" "$work/job-old.plist"
curl -sS --max-time 180 --unix-socket "$root/run/botkins.sock" -H 'Content-Type: application/json' -d '{"method":"update.install","args":[]}' http://localhost/v1/call > "$work/asked.json" || fail "The service did not take the request for an update."
[ "$(json .ok < "$work/asked.json")" = true ] || { cat "$work/asked.json" >&2; fail "The service refused the request for an update."; }
for _ in $(seq 1 150); do
  [ "$(status_field '.update.last?.to')" != "$broken" ] || [ "$(status_field '.update.last?.ok')" != false ] || break
  sleep 2
done
echo "The last install, as the service tells a phone: to $(status_field '.update.last?.to'), ok: $(status_field '.update.last?.ok'). $(status_field '.update.last?.message')"
[ "$(status_field '.update.last?.to')" = "$broken" ] && [ "$(status_field '.update.last?.ok')" = false ] || fail "The service does not say that the install of $broken failed."
status_field '.update.last?.message' | grep -q "Botkins $OLD was put back" || fail "The service does not say that $OLD was put back."
running_on "$OLD"
runs_javascript || fail "The service does not run the JavaScript host again."
cmp "$plist" "$work/job-old.plist" || fail "The job file is not $OLD's again."
[ ! -e "$prefix/botkins-terminal-$broken-macos-arm64" ] || fail "The broken version is still on disk."
ls "$prefix"
chats "Said after the failed update"
phone_chats "$work/pairing.json" "From the phone, after the failed update"
sleep 20
snapshot 2-failed
same 1-old 2-failed --added

step "2. \`botkins update\`, with $OLD's own updater, takes it to the Rust release $new"
latest "$new"
note_data
out=$(bk update) || fail "botkins update failed."
echo "$out"
case $out in *"Botkins $new is installed (it was $OLD)"*) ;; *) fail "botkins update did not say that it installed $new." ;; esac
running_on "$new"
runs_rust || fail "The service is not the Rust host, or it runs Node.js."
[ "$(status_field '.update.last?.ok')" = true ] && [ "$(status_field '.update.last?.to')" = "$new" ] || fail "The service does not say that the update went well."
ls "$prefix"

step "The copy of the data that the first start made is whole"
copy_is_whole

step "All of it is there, and it is used"
snapshot 3-new
same 2-failed 3-new --hosts
chats "Said after the update"
phone_chats "$work/pairing.json" "From the phone, after the update"
run doctor | tee "$work/doctor.txt" || true
! grep -q "^FAIL" "$work/doctor.txt" || fail "Doctor found something wrong."

step "More is made on the Rust host, and automatic updates are switched on"
chats "Written under the Rust version"
bk tasks add "Under Rust" --bot Nova --project Site
printf 'made-up-token-2' | bk credentials save "Rust token"
bk bots add Ada --role Tester --instructions "Be exact." --model openai-api/botkins-test-model
bk wiki add Under the Rust version
run config set updates.auto true
sleep 20
snapshot 4-new

step "3. Back to $OLD, the way the Rust host offers"
bk update --check | tee "$work/check.txt"
grep -q "To go back to $OLD: \`botkins update --back\`" "$work/check.txt" || fail "The way back to $OLD is not offered."
out=$(bk update --back --yes 2>&1) || { echo "$out"; fail "botkins update --back failed."; }
echo "$out"
case $out in *"Botkins $OLD is installed (it was $new)"*) ;; *) fail "botkins update --back did not say that it installed $OLD." ;; esac
running_on "$OLD"
runs_javascript || fail "The service is not the JavaScript host."
ls "$prefix"
[ ! -e "$prefix/botkins-terminal-$new-macos-arm64" ] || fail "The Rust release is still beside it: $OLD's updater would refuse to install it again."
manifest "$(cd "$prefix/current" && pwd -P)" > "$work/manifest.back"
diff "$work/manifest.published" "$work/manifest.back" || fail "$OLD is not the published one again."
echo "$OLD is the published one, file for file"
[ "$(bk config get updates.auto)" = false ] || fail "Automatic updates are still on."
echo "updates.auto is $(bk config get updates.auto)"
snapshot 5-back
same 4-new 5-back --hosts --changed config.updates.auto
same 2-failed 5-back --added --changed config.updates.auto
in_snapshot 5-back "Written under the Rust version"
in_snapshot 5-back "Said after the update"
in_snapshot 5-back "Under Rust"
in_snapshot 5-back "Rust token"
in_snapshot 5-back "Ada"
chats "Said on $OLD again"
phone_chats "$work/pairing.json" "From the phone, on $OLD again"

step "$OLD does not update itself now (it is given the mirror again, where $new is the latest)"
trust_run
run service restart --yes
running_on "$OLD"
bk update --check --json > "$work/check.json"
[ "$(json .status < "$work/check.json")" = available ] && [ "$(json .latest < "$work/check.json")" = "$new" ] || { cat "$work/check.json"; fail "$OLD does not see $new."; }
echo "it sees $new and leaves it; waiting through the check it makes after a start"
sleep 150
running_on "$OLD"
[ ! -e "$prefix/botkins-terminal-$new-macos-arm64" ] || fail "$OLD installed $new by itself."
[ "$(bk config get updates.auto)" = false ] || fail "Automatic updates are on."

step "4. And \`botkins update\` takes it to the Rust release once more"
snapshot 6-back
out=$(bk update 2>&1) || { echo "$out"; fail "botkins update failed."; }
echo "$out"
case $out in *"Botkins $new is installed (it was $OLD)"*) ;; *) fail "botkins update did not say that it installed $new." ;; esac
running_on "$new"
runs_rust || fail "The service is not the Rust host, or it runs Node.js."
snapshot 7-again
same 6-back 7-again --hosts
chats "Said after going on again"
phone_chats "$work/pairing.json" "From the phone, after going on again"

step "No secret in the logs"
cat "$root"/logs/*.log > "$work/all-logs.txt"
wc -l < "$work/all-logs.txt"
! grep -qE "botkins://pair|made-up-provider-key|made-up-token|made-up-password" "$work/all-logs.txt" || fail "A secret is in the log."

step "Uninstall"
uninstall

echo
echo "MACOS MOVE FROM $OLD AND BACK: PASSED"
