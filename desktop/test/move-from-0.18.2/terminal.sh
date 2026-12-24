#!/usr/bin/env bash
# The terminal host's scenarios, one step of the workflow at a time. SCOPE=system (the whole
# computer, installed as root) or user (one person's service).
#
#   terminal.sh install      0.18.2 by its own install.sh, filled with data
#   terminal.sh lanes        0.18.3 as a prerelease, then promoted: what 0.18.2 is offered
#   terminal.sh update       `botkins update` takes it to 0.18.3
#   terminal.sh back         back to 0.18.2 by hand, and what it then does by itself
#   terminal.sh auto-lane    automatic updates on, while 0.18.3 is a prerelease
#   terminal.sh auto         0.18.2 installs 0.18.3 by itself
#   terminal.sh auto-back    back by hand with automatic updates still on
#   terminal.sh user-auto    one person's service: back by hand, then 0.18.2 installs by itself
#   terminal.sh preview      from a preview build (OLD_VERSION) to the new version, back in both ways, and forward again
#   terminal.sh cut <download|unpack|switch|restart>   the power goes while the update runs
. "$(dirname "$0")/lib.sh"

SCOPE=${SCOPE:-system}
NEW_HOST=${NEW_HOST:-rust}
TUSER=tester
SITE=https://github.com/promptclickrun/Botkins
if [ "$SCOPE" = system ]; then
  INSTALL=/opt/botkins
  bk() { sudo env NODE_EXTRA_CA_CERTS="$CA" DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0 timeout 900 /usr/local/bin/botkins "$@"; }
  svc() { sudo systemctl "$@"; }
  log_of() { sudo journalctl --no-pager -o cat -u "$1.service"; }
  # The documented command, with the options after `sh -s --`.
  run_installer() { curl -fsSL "$SITE/releases/latest/download/install.sh" | sudo sh -s -- "$@"; }
else
  INSTALL=/home/$TUSER/.local/share/botkins-terminal
  as_user() (
    uid=$(id -u "$TUSER")
    # The runner's own folders are closed to this user.
    cd / && sudo -u "$TUSER" env -i HOME=/home/$TUSER USER=$TUSER LOGNAME=$TUSER SHELL=/bin/bash PATH=/home/$TUSER/.local/bin:/usr/local/bin:/usr/bin:/bin \
      XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" NODE_EXTRA_CA_CERTS="$CA" DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0 "$@"
  )
  bk() { as_user timeout 900 /home/$TUSER/.local/bin/botkins "$@"; }
  svc() { as_user systemctl --user "$@"; }
  log_of() { sudo journalctl --no-pager -o cat "_UID=$(id -u "$TUSER")" "USER_UNIT=$1.service" + "_UID=$(id -u "$TUSER")" "_SYSTEMD_USER_UNIT=$1.service"; }
  run_installer() { curl -fsSL "$SITE/releases/latest/download/install.sh" | as_user sh -s -- "$@"; }
fi

current() { sudo readlink -f "$INSTALL/current"; }
installed_folders() { sudo ls -A "$INSTALL"; }
data_root() { dirname "$(bk config path --json | json .path)"; }
# Printed after a failure: nothing in it may end the script before the failure is said.
logs() {
  say "── journal: botkins"
  log_of botkins | tail -n 60 || true
  say "── journal: botkins-update"
  log_of botkins-update | tail -n 30 || true
  sudo cat "$INSTALL/last-update.json" 2>/dev/null || true
  say "── what the host says of itself"
  bk status 2>&1 || true
  bk update --check --json 2>&1 || true
  say "Automatic updates: $(bk config get updates.auto 2>&1 || true)"
  svc list-units --all --no-pager 'botkins*' 2>&1 || true
}
# runs <version> <js|rust>: the service answers with this version, and it is that host.
runs() {
  within 150 version_is "$1" || { logs; fail "The service does not run Botkins $1 (it says \"$(version_of)\")."; }
  local pid program
  pid=$(svc show botkins.service -p MainPID --value)
  program=$(sudo cat "/proc/$pid/cmdline" | tr '\0' ' ')
  say "Running: Botkins $1 ($program)"
  case $2 in
    js) case $program in *cli/botkins.mjs*) ;; *) fail "The service does not run the JavaScript host." ;; esac ;;
    rust) case $program in *cli/botkins.mjs*) fail "The service does not run the Rust host." ;; esac ;;
  esac
}
doctor() {
  bk doctor > "$MOVE/doctor.txt" 2>&1 || true
  if grep -q "^Nothing needs fixing" "$MOVE/doctor.txt"; then
    say "Doctor: nothing needs fixing."
  else
    cat "$MOVE/doctor.txt"
    fail "Doctor found something wrong."
  fi
}
offer() { bk update --check --json; }
preview_builds() { bk config set updates.preview "$1"; }
# The installer over what is there, with the version to go to: how a person goes back by hand.
go_back() {
  hijack_on
  publish "$OLD" "$NEW"
  run_installer --version "$OLD"
  hijack_off
}
newer_folders() { installed_folders | grep "^botkins-terminal-$NEW-" || true; }
# The request the job of a person's own service runs as; for the whole computer it is botkins-update.service.
job_runs() {
  local state
  state=$(svc show botkins-update.service -p ActiveState --value 2>/dev/null)
  [ "$state" = activating ] || [ "$state" = active ]
}
job_done() { ! job_runs; }

install_old() {
  if [ "$SCOPE" = user ]; then
    id "$TUSER" > /dev/null 2>&1 || sudo useradd -m -s /bin/bash "$TUSER"
    sudo loginctl enable-linger "$TUSER"
    within 60 sudo test -S "/run/user/$(id -u "$TUSER")/bus" || fail "The test user's service manager did not start."
  fi
  step "Botkins $OLD, installed by its own install.sh as the documentation says"
  hijack_on
  publish "$OLD"
  run_installer
  hijack_off

  local folder
  if [ "$SIGNED" = 0 ]; then
    step "From here on it trusts this run's key. Nothing else in it is changed"
    folder=$(current)
    manifest "$folder" > "$MOVE/manifest.before"
    trust_in_helper "$folder/desktop/linux-service/botkins-update-helper.mjs"
    say "Replaced $folder/desktop/linux-service/botkins-release.asc ($(sudo sha256sum "$folder/desktop/linux-service/botkins-release.asc" | cut -c1-16)…) with the run's public key."
    sudo cp "$MOVE/key.asc" "$folder/desktop/linux-service/botkins-release.asc"
    manifest "$folder" > "$MOVE/manifest.after"
    diff "$MOVE/manifest.before" "$MOVE/manifest.after" || true
    [ "$(diff "$MOVE/manifest.before" "$MOVE/manifest.after" | grep -c '^>')" = 2 ] || fail "Other files than the two were changed."
  fi

  # The installer says "started" before the service answers.
  runs "$OLD" js
  bk relay off
  bk config set link.addresses 127.0.0.1
  bk config set updates.auto false
  svc restart botkins.service
  runs "$OLD" js
  fill
  doctor
  snapshot 1-old
}

# The new version on a computer that never had Botkins.
clean() {
  step "Botkins $NEW, installed by its own install.sh as the documentation says"
  hijack_on
  publish "$OLD" "$NEW"
  run_installer
  hijack_off
  runs "$NEW" "$NEW_HOST"
  bk relay off
  bk config set link.addresses 127.0.0.1
  svc restart botkins.service
  runs "$NEW" "$NEW_HOST"
  fill
  doctor
  snapshot 1-clean
  says_in_chats 1-clean "Said before the update"
  svc restart botkins.service
  runs "$NEW" "$NEW_HOST"
  chats Nova "Said after the second start"
  phone_chats "And from the phone, after the second start"
}

lanes() {
  hijack_on
  svc restart botkins.service
  runs "$OLD" js
  step "0.18.3 is a prerelease: 0.18.2 is not offered it"
  publish "$OLD" "$NEW:prerelease"
  local preview answer out
  for preview in false true; do
    preview_builds "$preview"
    answer=$(offer)
    say "Preview builds $preview: $(json '.status' <<< "$answer"), latest $(json '.latest' <<< "$answer")"
    [ "$(json .latest <<< "$answer")" != "$NEW" ] && [ "$(json .status <<< "$answer")" = current ] || fail "0.18.2 was offered a prerelease with preview builds $preview: $answer"
    out=$(bk update) || { logs; fail "botkins update failed."; }
    say "$out"
    [[ $out == *"$OLD is the latest"* ]] || fail "botkins update did not say that $OLD is the latest."
  done
  [ -z "$(newer_folders)" ] || fail "Something of $NEW was installed while it was a prerelease."
  runs "$OLD" js

  step "0.18.3 is promoted: 0.18.2 is offered it"
  publish "$OLD" "$NEW"
  for preview in true false; do
    preview_builds "$preview"
    answer=$(offer)
    say "Preview builds $preview: $(json '.status' <<< "$answer"), latest $(json '.latest' <<< "$answer"), can install: $(json '.canInstall' <<< "$answer")"
    [ "$(json .latest <<< "$answer")" = "$NEW" ] && [ "$(json .status <<< "$answer")" = available ] && [ "$(json .canInstall <<< "$answer")" = true ] || fail "0.18.2 is not offered the promoted $NEW with preview builds $preview: $answer"
  done
  hijack_off
}

# The update has happened: what is there, and what works.
after_update() {
  local from=$1 answer
  answer=$(bk status --json)
  say "The last install, as the service tells a phone: $(json '.update?.last' <<< "$answer")"
  [ "$(json .update.last.ok <<< "$answer")" = true ] && [ "$(json .update.last.to <<< "$answer")" = "$NEW" ] || fail "The service does not say that the update went well."
  step "Everything is there, and it is used"
  local root
  root=$(data_root)
  say "The data folder:"
  sudo ls -l "$root" "$root/data"
  snapshot 2-new
  same "$from" 2-new --hosts
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  doctor
}

update() {
  hijack_on
  publish "$OLD" "$NEW"
  step "\`botkins update\`, as a person at a terminal types it"
  local out
  out=$(bk update) || { logs; fail "botkins update failed."; }
  say "$out"
  [[ $out == *"Botkins $NEW is installed (it was $OLD)"* ]] || fail "botkins update did not say that it installed $NEW."
  runs "$NEW" "$NEW_HOST"
  hijack_off
  say "Installed: $(installed_folders | tr '\n' ' ')"
  after_update 1-old
  step "\`botkins update\` again (0.18.3 asks the real GitHub: it does not trust the stand-in's certificate)"
  out=$(bk update) || fail "botkins update failed on $NEW."
  say "$out"
  [[ $out == *"$NEW is the latest"* ]] || fail "botkins update did not say that $NEW is current."
  runs "$NEW" "$NEW_HOST"
}

back() {
  step "Something is written under the Rust version"
  chats Nova "Written under the Rust version"
  bk tasks add "Under Rust" --bot Nova --project Site
  sleep 20
  snapshot 3-new
  step "Back to $OLD by hand: the installer, with --version $OLD"
  go_back
  runs "$OLD" js
  step "0.18.2 opens the data and shows what was written under the Rust version"
  snapshot 4-back
  same 3-new 4-back --hosts
  same 1-old 4-back --added
  says_in_chats 4-back "Written under the Rust version"
  says_in_chats 4-back "Said after the update"
  grep -q '"Under Rust"' "$MOVE/snap/4-back/tasks.json" || fail "The task made under the Rust version is not there."
  chats Nova "Said on the old version again"
  phone_chats "And the phone, on the old version again"

  step "What 0.18.2 then does by itself"
  hijack_on
  publish "$OLD" "$NEW"
  say "Automatic updates: $(bk config get updates.auto)"
  svc restart botkins.service
  sleep 90
  runs "$OLD" js
  log_of botkins | grep -i -E "update|available" | tail -n 3 || true
  say "Automatic updates are off, so it stays on $OLD."
  local answer out code left
  answer=$(offer)
  [ "$(json .status <<< "$answer")" = available ] || fail "0.18.2 does not offer $NEW after going back: $answer"
  step "\`botkins update\` on it again"
  left=$(newer_folders)
  say "Left in $INSTALL from before: ${left:-nothing of $NEW}"
  code=0
  out=$(bk update 2>&1) || code=$?
  say "$out"
  if [ "$code" != 0 ]; then
    [[ $out == *"already unpacked"* ]] || fail "botkins update failed for another reason."
    finding "After going back by hand, 0.18.2 refuses to install $NEW again: the folder $left stays in $INSTALL and is in its way. Whatever takes a person back has to take that folder away."
    sudo rm -rf "${INSTALL:?}/$left"
    out=$(bk update) || { logs; fail "botkins update fails with the folder gone too."; }
    say "$out"
  fi
  runs "$NEW" "$NEW_HOST"
  hijack_off
  chats Nova "Said after going on again"
}

auto_lane() {
  step "Automatic updates and preview builds on, while 0.18.3 is a prerelease"
  hijack_on
  publish "$OLD" "$NEW:prerelease"
  preview_builds true
  bk config set updates.auto true
  svc restart botkins.service
  runs "$OLD" js
  say "Waiting through the check it makes after a start."
  sleep 100
  runs "$OLD" js
  [ -z "$(newer_folders)" ] || fail "0.18.2 installed a prerelease by itself."
  [ "$(svc show botkins-update.service -p ExecMainStartTimestampMonotonic --value)" = 0 ] || fail "The update job ran for a prerelease."
  preview_builds false
  hijack_off
  snapshot 1-auto
}

# Waits for 0.18.2 to install 0.18.3 with nothing asked of it.
installs_by_itself() {
  hijack_on
  publish "$OLD" "$NEW"
  svc restart botkins.service
  say "Nothing is asked of it: it looks after the start, and installs when no bot is working."
  within 420 version_is "$NEW" || { logs; fail "0.18.2 did not install $NEW by itself."; }
  within 200 job_done || fail "The update job did not end."
  log_of botkins-update | tail -n 6
  runs "$NEW" "$NEW_HOST"
  hijack_off
}

auto() {
  step "0.18.2's automatic update takes it to 0.18.3"
  installs_by_itself
  after_update 1-auto
}

auto_back() {
  step "Back to $OLD by hand, with automatic updates still on"
  chats Nova "Written under the Rust version"
  sleep 20
  snapshot 3-new
  go_back
  runs "$OLD" js
  snapshot 4-back
  same 3-new 4-back --hosts
  says_in_chats 4-back "Written under the Rust version"
  say "Automatic updates: $(bk config get updates.auto)"
  step "What 0.18.2 does by itself"
  hijack_on
  publish "$OLD" "$NEW"
  svc restart botkins.service
  sleep 120
  within 200 job_done || true
  log_of botkins-update | tail -n 6
  sudo cat "$INSTALL/last-update.json" || true
  runs "$OLD" js
  local left
  left=$(newer_folders)
  if sudo grep -q "already unpacked" "$INSTALL/last-update.json" 2>/dev/null; then
    finding "After going back by hand with automatic updates on, 0.18.2 tries to install $NEW at each check and is refused (\"already unpacked\"), and says so to paired phones."
  fi
  say "The folder that is left is in the way: $left. Taken away, as a proper way back would:"
  sudo rm -rf "${INSTALL:?}/$left"
  svc restart botkins.service
  within 420 version_is "$NEW" || { logs; fail "With the folder gone it did not install $NEW."; }
  within 200 job_done || true
  finding "With automatic updates on and nothing in its way, 0.18.2 installs $NEW again by itself within minutes of going back: going back has to switch automatic updates off."
  runs "$NEW" "$NEW_HOST"
  hijack_off
  chats Nova "Said after it went on by itself"
}

user_auto() {
  step "One person's service: back to $OLD, automatic updates on"
  go_back
  runs "$OLD" js
  local left
  left=$(newer_folders)
  sudo rm -rf "${INSTALL:?}/$left"
  bk config set updates.auto true
  snapshot 1-auto
  step "0.18.2 installs 0.18.3 by itself, through systemd-run in the person's own service manager"
  installs_by_itself
  after_update 1-auto
}

# ── The power goes ─────────────────────────────────────────────────────────────────────────────

SHIMS=/opt/move-cut
# Programs the update job runs, standing in for a slow machine: at the chosen point they wait, and
# the power goes. Nothing of 0.18.2 is changed.
shims() {
  sudo mkdir -p "$SHIMS" /run/move-cut
  sudo tee "$SHIMS/shim" > /dev/null << 'SHIM'
#!/bin/sh
# Stands in for the program of its own name: waits at the point where the test cuts the power.
name=$(basename "$0")
real=$(PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin command -v "$name")
at=$(cat /run/move-cut/at 2>/dev/null)
stop_here() { : > /run/move-cut/hit; sleep 900; }
case "$name:$at" in
  gpg:download | gpgv:download) stop_here ;;
  tar:unpack)
    case " $* " in *" -xzf "*"/.update-"*)
      "$real" "$@" || exit
      stop_here ;;
    esac ;;
  systemctl:restart) case " $* " in *" restart botkins.service "*) stop_here ;; esac ;;
esac
exec "$real" "$@"
SHIM
  sudo chmod 755 "$SHIMS/shim"
  local name
  for name in gpg gpgv tar systemctl; do sudo ln -sf shim "$SHIMS/$name"; done
  sudo mkdir -p /etc/systemd/system/botkins-update.service.d
  printf '[Service]\nEnvironment=PATH=%s:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n' "$SHIMS" | sudo tee /etc/systemd/system/botkins-update.service.d/move-cut.conf > /dev/null
  sudo systemctl daemon-reload
}

power_cut() {
  local point=$1 before expected kind watcher=""
  [ "$SCOPE" = system ] || fail "The power is cut under the service for the whole computer."
  before=$(sudo readlink /opt/botkins/current)
  case $before in botkins-terminal-$OLD-*) ;; *) fail "This step starts on $OLD, not $before." ;; esac
  [ -z "$(newer_folders)" ] || sudo rm -rf "/opt/botkins/botkins-terminal-$NEW-linux-$ARCH"
  step "The power goes $(case $point in download) echo "after the download" ;; unpack) echo "after unpacking" ;; switch) echo "just after the switch" ;; restart) echo "after the switch, before the restart" ;; esac)"
  hijack_on
  publish "$OLD" "$NEW"
  shims
  sudo rm -f /run/move-cut/at /run/move-cut/hit
  if [ "$point" = switch ]; then
    # Watched from outside: the moment `current` names another folder, everything of the job ends.
    sudo sh -c 'i=0; while [ "$(readlink /opt/botkins/current)" = "$1" ] && [ $i -lt 40000 ]; do sleep 0.01; i=$((i+1)); done; systemctl kill --signal=SIGKILL botkins-update.service; : > /run/move-cut/hit' sh "$before" &
    watcher=$!
  else
    printf '%s\n' "$point" | sudo tee /run/move-cut/at > /dev/null
  fi
  say "The update is asked for as a phone asks it: the service leaves its request, and the root job installs."
  (cd / && sudo runuser -u botkins -- env NODE_EXTRA_CA_CERTS="$CA" /usr/local/bin/botkins update)
  within 420 sudo test -e /run/move-cut/hit || { logs; fail "The update never reached the point \"$point\"."; }
  [ -z "$watcher" ] || wait "$watcher"
  sudo systemctl kill --signal=SIGKILL botkins-update.service 2> /dev/null || true
  sudo systemctl kill --signal=SIGKILL botkins.service 2> /dev/null || true
  say "Left on disk: $(sudo ls -A /opt/botkins | tr '\n' ' '); current → $(sudo readlink /opt/botkins/current)"

  step "The power comes back"
  sudo rm -rf /run/move-cut /etc/systemd/system/botkins-update.service.d
  sudo systemctl daemon-reload
  sudo systemctl reset-failed
  sudo systemctl restart botkins-update.path
  sudo systemctl restart botkins.service
  case $point in download | unpack) expected=$OLD kind=js ;; *) expected=$NEW kind=rust ;; esac
  local target
  target=$(basename "$(current)")
  [ "$target" = "botkins-terminal-$expected-linux-$ARCH" ] || fail "current names $target."
  runs "$expected" "$kind"
  snapshot "cut-$point"
  if [ "$expected" = "$NEW" ]; then same 1-old "cut-$point" --added --hosts; else same 1-old "cut-$point" --added; fi
  chats Nova "Said after the power cut ($point)"
  # The stand-in is only for 0.18.2: 0.18.3 does not trust its certificate.
  [ "$expected" = "$OLD" ] || hijack_off
  # Asked again for a while: a check the service began while the stand-in was on may be under way.
  within 90 asks_for_updates || { cat "$MOVE/check.txt"; fail "botkins update --check fails after the power cut."; }
  cat "$MOVE/check.txt"
  hijack_off
  doctor
  say "One working version, $expected, after the cut."
}

asks_for_updates() { bk update --check > "$MOVE/check.txt" 2>&1; }

# After a cut that left the new version in place: back on 0.18.2 by hand for the next one.
reset_to_old() {
  go_back
  local left
  left=$(newer_folders)
  [ -z "$left" ] || sudo rm -rf "${INSTALL:?}/$left"
  runs "$OLD" js
}

# The installer that belongs to a version, asked for that version: how a person gets one that is not the latest.
install_version() {
  say "\$ curl -fsSL …/releases/download/v$1/install.sh | sh -s -- --version $1"
  if [ "$SCOPE" = system ]; then
    curl -fsSL "$SITE/releases/download/v$1/install.sh" | sudo sh -s -- --version "$1"
  else
    curl -fsSL "$SITE/releases/download/v$1/install.sh" | as_user sh -s -- --version "$1"
  fi
}
# What a person copies first and puts back: the data, and the key it is locked with.
if [ "$SCOPE" = system ]; then KEPT="var/lib/botkins etc/botkins"; else KEPT="home/$TUSER/.local/share/botkins home/$TUSER/.config/botkins"; fi

# From a preview build. Its host trusts no stand-in's certificate, so all of this asks the real GitHub: before the
# promotion the new version is named to the installer, after it `botkins update` takes it.
preview() {
  local latest out one copy=$MOVE/before.tar.gz
  hijack_off
  latest=$(curl -sI -o /dev/null -w '%{redirect_url}' "$SITE/releases/latest")
  latest=${latest##*/v}
  say "The latest release on GitHub: $latest"
  if [ "$SCOPE" = user ]; then
    id "$TUSER" > /dev/null 2>&1 || sudo useradd -m -s /bin/bash "$TUSER"
    sudo loginctl enable-linger "$TUSER"
    within 60 sudo test -S "/run/user/$(id -u "$TUSER")/bus" || fail "The test user's service manager did not start."
  fi
  step "Botkins $OLD, by its own installer"
  install_version "$OLD"
  runs "$OLD" rust
  bk relay off
  bk config set link.addresses 127.0.0.1
  bk config set updates.auto false
  svc restart botkins.service
  runs "$OLD" rust
  fill
  doctor
  snapshot 1-old
  svc cat botkins.service > "$MOVE/unit.old"

  step "The service stopped, and a copy of the data and the key"
  svc stop botkins.service
  # posix keeps the times of files to the fraction of a second.
  # shellcheck disable=SC2086
  sudo tar --format=posix -C / -czpf "$copy" $KEPT
  ls -l "$copy"
  svc start botkins.service
  runs "$OLD" rust

  if [ "$latest" = "$NEW" ]; then
    step "\`botkins update\`, as a person at a terminal types it"
    out=$(bk update) || { logs; fail "botkins update failed."; }
    say "$out"
    [[ $out == *"Botkins $NEW is installed (it was $OLD)"* ]] || fail "botkins update did not say that it installed $NEW."
  else
    step "$NEW is not the latest release yet: named to the installer"
    install_version "$NEW"
  fi
  runs "$NEW" rust
  say "Installed: $(installed_folders | tr '\n' ' ')"
  svc cat botkins.service > "$MOVE/unit.new"
  if diff "$MOVE/unit.old" "$MOVE/unit.new"; then say "The service's file is the same as before."; else say "The service's file changed, as above."; fi
  step "Everything is there, and it is used"
  snapshot 2-new
  same 1-old 2-new --hosts "${NEW_DEFAULTS[@]}"
  chats Nova "Written under the new version"
  phone_chats "And from the phone, after the update"
  doctor
  sleep 20
  snapshot 3-new

  if [ "$SCOPE" = user ]; then
    step "Back to $OLD, with the data as it is now: \`current\` pointed at the folder that was kept"
    sudo test -d "$INSTALL/botkins-terminal-$OLD-linux-$ARCH" || fail "The folder of $OLD was not kept: $(installed_folders | tr '\n' ' ')"
    as_user ln -sfn "botkins-terminal-$OLD-linux-$ARCH" "$INSTALL/current"
    svc restart botkins.service
  else
    step "Back to $OLD, with the data as it is now: its installer"
    install_version "$OLD"
  fi
  runs "$OLD" rust
  snapshot 4-back
  same 3-new 4-back --hosts "${NEW_DEFAULTS[@]}"
  says_in_chats 4-back "Written under the new version"
  chats Nova "Said after going back"
  phone_chats "And from the phone, after going back"

  step "Back to $OLD with the copy of the data and the key too"
  svc stop botkins.service
  for one in $KEPT; do sudo mv "/$one" "/$one.after"; done
  sudo tar -C / -xzpf "$copy"
  svc start botkins.service
  runs "$OLD" rust
  snapshot 5-copy
  same 1-old 5-copy --hosts
  chats Nova "Said on the copy"
  doctor

  step "Forward to $NEW again"
  if [ "$latest" = "$NEW" ]; then bk update || { logs; fail "botkins update failed the second time."; }; else install_version "$NEW"; fi
  runs "$NEW" rust
  snapshot 6-forward
  says_in_chats 6-forward "Said on the copy"
  chats Nova "Said at the end"
  phone_chats "And from the phone, at the end"
  doctor
  say "TERMINAL HOST, $SCOPE, $OLD to $NEW (latest was $latest): PASSED"
}

action=$1
shift
case $action in
  preview) preview ;;
  install) install_old ;;
  clean) clean ;;
  lanes) lanes ;;
  update) update ;;
  back) back ;;
  auto-lane) auto_lane ;;
  auto) auto ;;
  auto-back) auto_back ;;
  user-auto) user_auto ;;
  cut) power_cut "$@" ;;
  reset) reset_to_old ;;
  logs) logs ;;
  *) fail "Unknown step $action" ;;
esac
