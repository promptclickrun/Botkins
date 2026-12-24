#!/usr/bin/env bash
# The desktop app from its tar.gz, run by a systemd system service, with the root helper and the
# `botkins-update` units that update it (desktop/linux-service/README.md). HELPER=old installs the
# helper and units that came with 0.18.2, as computers have them; HELPER=checkout the ones of this
# checkout.
#
#   desktop.sh install | lanes | update | back | forward | later | again | cut <download|unpack|restart>
#   desktop.sh by-hand <tar.gz> | by-update <tar.gz> | released-line | go-back-line <version> <latest release>
#   desktop.sh go-back-undone <on|off>   going back that the updater undoes, with automatic updates on or off before
. "$(dirname "$0")/lib.sh"
. "$here/app.sh"

HELPER=${HELPER:-old}
SERVICE_DIR=resources/app/desktop/linux-service
current() { sudo readlink /opt/botkins/current; }
helper_result() { systemctl show botkins-update.service -p Result --value; }
helper_started() { systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value; }
helper_busy() {
  local state
  state=$(systemctl show botkins-update.service -p ActiveState --value)
  [ "$state" = activating ] || [ "$state" = active ]
}
# Waits for a run of the helper that started after $1 to end; prints what it said.
helper_ran() {
  within 120 bash -c "[ \"\$(systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)\" != $1 ]" || { logs; fail "The updater's job never started."; }
  local until=$((SECONDS + 600))
  while helper_busy; do
    [ "$SECONDS" -lt "$until" ] || { logs; fail "The updater's job did not end."; }
    sleep 3
  done
  sudo journalctl --no-pager -o cat -u botkins-update.service | tail -n 8
  say "The job's result: $(helper_result)"
}

# The files of the helper, from the release as it is installed or from this checkout.
install_helper() {
  local from=$1 key
  key=$(cat "$MOVE/fingerprint")
  sudo install -d -m 0755 /usr/local/libexec /etc/botkins
  sudo install -m 0600 "$from/update.json.example" /etc/botkins/update.json
  # The administrator's step that names whose signature counts: the run's key instead of Botkins'.
  sudo gpg --batch --yes --homedir "$MOVE/gnupg-root" --dearmor --output /etc/botkins/release.gpg "$MOVE/key.asc"
  sudo chmod 644 /etc/botkins/release.gpg
  say "/etc/botkins/release.gpg holds the run's key ($key), not the Botkins release key."
  sudo install -m 0644 "$from/botkins-update-helper.mjs" /usr/local/libexec/botkins-update-helper.mjs
  trust_in_helper /usr/local/libexec/botkins-update-helper.mjs
  sudo install -m 0644 "$from/botkins-update.service" /etc/systemd/system/botkins-update.service
  sudo install -m 0644 "$from/botkins-update@.service" /etc/systemd/system/botkins-update@.service
  sed "s/subject.user === \"botkins\"/subject.user === \"$APPUSER\"/" "$from/49-botkins-update.rules.example" | sudo tee /etc/polkit-1/rules.d/49-botkins-update.rules > /dev/null
  sudo systemctl daemon-reload
  sudo systemctl restart polkit 2> /dev/null || true
}

install_old() {
  app_packages
  step "Botkins $OLD from its tar.gz, installed as linux-service/README.md says"
  sudo install -d -m 0755 /opt/botkins
  sudo tar --no-same-owner -xzf "$MOVE/releases/v$OLD/botkins-desktop-$OLD$SUFFIX.tar.gz" -C /opt/botkins
  sudo ln -sfn "/opt/botkins/botkins-desktop-$OLD$SUFFIX" /opt/botkins/current
  sudo chown root:root /opt/botkins/current/chrome-sandbox
  sudo chmod 4755 /opt/botkins/current/chrome-sandbox
  mkdir -p -m 700 "$MOVE/gnupg-root"
  local from
  if [ "$HELPER" = checkout ]; then
    from=$desktop/desktop/linux-service
    if cmp -s "$from/botkins-update-helper.mjs" "/opt/botkins/current/$SERVICE_DIR/botkins-update-helper.mjs"; then
      say "The checkout's helper is byte for byte 0.18.2's. The newer helper is to come."
    else
      say "The checkout's helper differs from 0.18.2's."
    fi
  else
    from=/opt/botkins/current/$SERVICE_DIR
  fi
  step "The updater ($HELPER helper) and its units"
  install_helper "$from"
  app_service /opt/botkins/current/botkins-desktop
  app_start "$OLD"
  first_run
  fill
  app_doctor
  snapshot 1-old
  # The data as 0.18.2 left it, for starting the new version on it again and again.
  app_stop
  sudo cp -a "$DATA" "$MOVE/data-old"
}

lanes() {
  hijack_on
  app_start "$OLD"
  local preview answer
  step "0.18.3 is a prerelease: the app is not offered it"
  publish "$OLD" "$NEW:prerelease"
  for preview in false true; do
    preview_switch "$preview"
    say "Preview builds $preview"
    look
    [ "$(json .latest <<< "$answer")" != "$NEW" ] && [ "$(json .status <<< "$answer")" = current ] || fail "0.18.2 was offered a prerelease with preview builds $preview: $answer"
  done
  [ "$(current)" = "/opt/botkins/botkins-desktop-$OLD$SUFFIX" ] || fail "current moved."
  step "0.18.3 is promoted: the app is offered it"
  publish "$OLD" "$NEW"
  for preview in true false; do
    preview_switch "$preview"
    say "Preview builds $preview"
    look
    [ "$(json .latest <<< "$answer")" = "$NEW" ] && [ "$(json .status <<< "$answer")" = available ] && [ "$(json .canInstall <<< "$answer")" = true ] || fail "0.18.2 is not offered the promoted $NEW with preview builds $preview: $answer"
  done
  hijack_off
}

# After the helper switched: the app on the new version, with its data.
on_new() {
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || { logs; fail "current is $(current)."; }
  [ "$(sudo stat -c '%U %a' /opt/botkins/current/chrome-sandbox)" = "root 4755" ] || fail "The sandbox helper of $NEW is not root's."
  app_up "$NEW"
}

update() {
  hijack_on
  publish "$OLD" "$NEW"
  app_start "$OLD"
  local started invocation since
  since=$(now)
  started=$(helper_started)
  invocation=$(systemctl show botkins.service -p InvocationID --value)
  step "Install update, as the person presses it in the window"
  look
  win "window.botkins.installAppUpdate().then((state) => state, (error) => ({ error: error.message }))" || say "(the window closed as the app restarted)"
  helper_ran "$started"
  [ "$(helper_result)" = success ] || { logs; fail "The helper did not install $NEW."; }
  [ "$(systemctl show botkins.service -p InvocationID --value)" != "$invocation" ] || fail "The app was not restarted."
  hijack_off
  on_new
  lost_calls "$since"
  step "It keeps the data, and is used"
  data_listing
  snapshot 2-new
  same 1-old 2-new --hosts
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  app_doctor

  step "What 0.18.3 finds of the old helper and units"
  local answer
  answer=$(update_status)
  say "Update status: $answer"
  [ "$(json .back?.canInstall <<< "$answer")" != true ] || fail "A button to go back is offered, which the old helper cannot do."
  preview_switch true
  look
  [ "$(json .back?.canInstall <<< "$answer")" != true ] || fail "A button to go back is offered with preview builds on, which the old helper cannot do."
  preview_switch false
  say "$(systemctl show 'botkins-update@back.service' 'botkins-update@preview.service' -p Id -p LoadState | tr '\n' ' ')"
  # What the old units do when started, as a newer app could start them.
  hijack_on
  local kind
  for kind in back preview; do
    say "── botkins-update@$kind.service, started by the app's user"
    as_app systemctl --no-ask-password start "botkins-update@$kind.service" && say "(it ended well)" || say "(it failed)"
    # The helper's own words for why, without the service manager's and the stack's.
    sudo journalctl --no-pager -o cat -u "botkins-update@$kind.service" | grep -v -E "^ +at |^botkins-update@|^Failed to start|^Starting " | tail -n 8 || true
    [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || fail "botkins-update@$kind.service changed the version."
  done
  hijack_off
  app_up "$NEW"
}

go_back_by_hand() {
  app_stop
  sudo ln -sfn "/opt/botkins/botkins-desktop-$OLD$SUFFIX" /opt/botkins/current
  app_start "$OLD"
}

back() {
  step "Something is written under the Rust version"
  chats Nova "Written under the Rust version"
  bk tasks add "Under Rust" --bot Nova --project Site
  sleep 20
  snapshot 3-new
  step "Back to $OLD by hand: \`current\` points at its folder again"
  go_back_by_hand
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
  app_start "$OLD"
  local started answer
  started=$(helper_started)
  sleep 60
  answer=$(update_status)
  say "Update status after a minute: $answer"
  [ "$(helper_started)" = "$started" ] && [ "$(current)" = "/opt/botkins/botkins-desktop-$OLD$SUFFIX" ] || fail "With automatic updates off, something was installed."
  say "Automatic updates are off, so it stays on $OLD."

  step "Automatic updates switched on, on 0.18.2"
  auto_switch true
  look
  within 300 bash -c "[ \"\$(systemctl show botkins-update.service -p ExecMainStartTimestampMonotonic --value)\" != $started ]" || { logs; fail "Automatic updates did not start the job."; }
  helper_ran "$started"
  if [ "$(helper_result)" = success ]; then
    on_new
    finding "With automatic updates on, 0.18.2 installs $NEW again by itself after going back: going back has to switch them off."
  else
    sudo journalctl --no-pager -o cat -u botkins-update.service > "$MOVE/helper.log"
    grep -q "already exists" "$MOVE/helper.log" || { logs; fail "The helper failed for another reason."; }
    [ "$(current)" = "/opt/botkins/botkins-desktop-$OLD$SUFFIX" ] || fail "current moved."
    say "Status: $(update_status)"
    finding "After going back by hand, the 0.18.2 desktop app can't install $NEW again: its helper refuses because the folder of $NEW is still in /opt/botkins (\"The requested version directory already exists.\"). Going back has to take that folder away."
    app_up "$OLD"
  fi
  auto_switch false
  hijack_off
}

# The way on again, once nothing is in its way.
forward() {
  step "With the folder of $NEW taken away, 0.18.2 goes on to it again"
  hijack_on
  publish "$OLD" "$NEW"
  [ "$(current)" = "/opt/botkins/botkins-desktop-$OLD$SUFFIX" ] || go_back_by_hand
  sudo rm -rf "/opt/botkins/botkins-desktop-$NEW$SUFFIX"
  app_start "$OLD"
  local started
  started=$(helper_started)
  look
  win "window.botkins.installAppUpdate().then((state) => state, (error) => ({ error: error.message }))" || say "(the window closed as the app restarted)"
  helper_ran "$started"
  [ "$(helper_result)" = success ] || { logs; fail "The helper did not install $NEW the second time."; }
  hijack_off
  on_new
  says_in_chats_now "Said on the old version again"
}
says_in_chats_now() {
  snapshot now
  says_in_chats now "$1"
}

# 0.18.3 with the old helper and a later stable release: the helper is all that installs it.
later() {
  step "A later stable release, installed from 0.18.3 by the helper that is on the computer"
  local next=${NEW%.*}.$((${NEW##*.} + 1)) work
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || fail "This step starts on $NEW."
  work=$(mktemp -d "$MOVE/next-XXXXXX")
  # The same build under the next number's folder: what the helper looks at is the folder and the signature.
  tar -xzf "$MOVE/releases/v$NEW/botkins-desktop-$NEW$SUFFIX.tar.gz" -C "$work"
  mv "$work/botkins-desktop-$NEW$SUFFIX" "$work/botkins-desktop-$next$SUFFIX"
  mkdir -p "$MOVE/releases/v$next"
  tar -C "$work" --owner=0 --group=0 --numeric-owner -cf - "botkins-desktop-$next$SUFFIX" | gzip -1 > "$MOVE/releases/v$next/botkins-desktop-$next$SUFFIX.tar.gz"
  rm -rf "$work"
  (cd "$MOVE/releases/v$next" && sha256sum botkins-desktop-* > SHA256SUMS)
  GNUPGHOME=$MOVE/gnupg gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$MOVE/releases/v$next/SHA256SUMS.asc" "$MOVE/releases/v$next/SHA256SUMS"
  GNUPGHOME=$MOVE/gnupg gpgconf --kill gpg-agent || true
  hijack_on
  publish "$OLD" "$NEW" "$next"
  local started
  started=$(helper_started)
  # What the app's Install button does (linux-update).
  as_app systemctl --no-ask-password start --no-block botkins-update.service
  helper_ran "$started"
  [ "$(helper_result)" = success ] || { logs; fail "The helper did not install a later release over $NEW."; }
  [ "$(current)" = "/opt/botkins/botkins-desktop-$next$SUFFIX" ] || fail "current is $(current)."
  hijack_off
  app_up "$NEW"
  chats Nova "Said after the later update"
}

# The first start of the new version on the old one's data, many times over: the window has been
# seen to lose calls on such a start, and once in many starts is still somebody's.
again() {
  local rounds=20 i since
  step "The first start of $NEW on $OLD's data, $rounds times over"
  app_stop
  sudo ln -sfn "/opt/botkins/botkins-desktop-$NEW$SUFFIX" /opt/botkins/current
  for i in $(seq 1 "$rounds"); do
    app_stop
    sudo rm -rf "$DATA"
    sudo cp -a "$MOVE/data-old" "$DATA"
    since=$(now)
    say "── start $i"
    app_start "$NEW"
    lost_calls "$since"
  done
}

# ── The power goes while the helper runs ───────────────────────────────────────────────────────

SHIMS=/opt/move-cut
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
  gpgv:download) stop_here ;;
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
  for name in gpgv tar systemctl; do sudo ln -sf shim "$SHIMS/$name"; done
  sudo mkdir -p /etc/systemd/system/botkins-update.service.d
  printf '[Service]\nEnvironment=PATH=%s:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n' "$SHIMS" | sudo tee /etc/systemd/system/botkins-update.service.d/move-cut.conf > /dev/null
  sudo systemctl daemon-reload
}

power_cut() {
  local point=$1 expected target
  [ "$(current)" = "/opt/botkins/botkins-desktop-$OLD$SUFFIX" ] || fail "This step starts on $OLD."
  step "The power goes $(case $point in download) echo "after the download" ;; unpack) echo "after unpacking" ;; restart) echo "after the switch, before the restart" ;; esac)"
  hijack_on
  publish "$OLD" "$NEW"
  app_start "$OLD"
  shims
  sudo rm -f /run/move-cut/hit
  printf '%s\n' "$point" | sudo tee /run/move-cut/at > /dev/null
  as_app systemctl --no-ask-password start --no-block botkins-update.service
  within 600 sudo test -e /run/move-cut/hit || { logs; fail "The update never reached the point \"$point\"."; }
  sudo systemctl kill --signal=SIGKILL botkins-update.service
  sudo systemctl kill --signal=SIGKILL botkins.service 2> /dev/null || true
  say "Left on disk: $(sudo ls -A /opt/botkins | tr '\n' ' '); current → $(current)"
  step "The power comes back"
  sudo rm -rf /run/move-cut /etc/systemd/system/botkins-update.service.d
  sudo systemctl daemon-reload
  sudo systemctl reset-failed
  case $point in restart) expected=$NEW ;; *) expected=$OLD ;; esac
  target=/opt/botkins/botkins-desktop-$expected$SUFFIX
  [ "$(current)" = "$target" ] || fail "current is $(current), not $target."
  [ "$(sudo stat -c '%U %a' "$target/chrome-sandbox")" = "root 4755" ] || fail "The sandbox helper of the version in use is not root's."
  hijack_off
  app_start "$expected"
  snapshot "cut-$point"
  if [ "$expected" = "$NEW" ]; then same 1-old "cut-$point" --added --hosts; else same 1-old "cut-$point" --added; fi
  chats Nova "Said after the power cut ($point)"
  say "One working version, $expected, after the cut."
}

# ── The line that installs the newer updater, and then the app's own button that goes back ──────
# For packages built from a checkout. These start on 0.18.2 with the helper and units that came with it.

# What the app tells an administrator to run, out of a message of $answer.
the_line() {
  local words
  words=$(json "$1" <<< "$answer")
  printf '%s' "${words#*An administrator installs it with: }"
}
checks_that_folder() { say "Its linux-service folder: $(ls "/opt/botkins/current/$SERVICE_DIR" | tr '\n' ' ')"; }

# The package in $1 put over the installed one by hand, as linux-service/README.md says.
by_hand() {
  step "Botkins $NEW from its tar.gz, over $(basename "$(current)"), as linux-service/README.md says"
  app_stop
  sudo tar --no-same-owner -xzf "$1" -C /opt/botkins
  sudo ln -sfn "/opt/botkins/botkins-desktop-$NEW$SUFFIX" /opt/botkins/current
  sudo chown root:root /opt/botkins/current/chrome-sandbox
  sudo chmod 4755 /opt/botkins/current/chrome-sandbox
  app_start "$NEW"
  snapshot 2-new
  same 1-old 2-new --added --hosts
  checks_that_folder
}

# The package in $1 installed by the old helper on the computer, which is what the Update button starts.
# It is signed with a key made for this run, so for this once the helper and its key are the run's own.
by_update() {
  local started fingerprint release=$MOVE/releases/v$NEW
  step "Botkins $NEW, installed over $(basename "$(current)") by the helper that is on the computer"
  mkdir -m 700 "$MOVE/gnupg"
  GNUPGHOME=$MOVE/gnupg gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key "Botkins move test key <move@example.invalid>" ed25519 sign 2d 2> /dev/null
  GNUPGHOME=$MOVE/gnupg gpg --batch --yes --armor --output "$MOVE/run-key.asc" --export
  fingerprint=$(GNUPGHOME=$MOVE/gnupg gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }')
  mkdir -p "$release"
  cp "$1" "$release/botkins-desktop-$NEW$SUFFIX.tar.gz"
  (cd "$release" && sha256sum botkins-desktop-* > SHA256SUMS)
  GNUPGHOME=$MOVE/gnupg gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$release/SHA256SUMS.asc" "$release/SHA256SUMS"
  GNUPGHOME=$MOVE/gnupg gpgconf --kill gpg-agent || true
  sudo gpg --batch --yes --homedir "$MOVE/gnupg-root" --dearmor --output /etc/botkins/release.gpg "$MOVE/run-key.asc"
  sudo sed -i "s/$REAL_KEY/$fingerprint/" /usr/local/libexec/botkins-update-helper.mjs
  publish "$OLD" 0.18.3 "$NEW"
  hijack_on
  started=$(helper_started)
  as_app systemctl --no-ask-password start --no-block botkins-update.service
  helper_ran "$started"
  [ "$(helper_result)" = success ] || { logs; fail "The old helper did not install $NEW."; }
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || fail "current is $(current)."
  hijack_off
  # The computer's own release key again: what is gone back to is checked against it.
  sudo gpg --batch --yes --homedir "$MOVE/gnupg-root" --dearmor --output /etc/botkins/release.gpg "$MOVE/releases/v$OLD/botkins-release.asc"
  app_up "$NEW"
  snapshot 2-new
  same 1-old 2-new --added --hosts
  checks_that_folder
}

# What a released version with no such folder tells an administrator, and what comes of doing it.
released_line() {
  local answer line
  app_up "$NEW"
  step "Botkins $NEW as it was released: the line that it shows, run"
  look
  say "Going back: $(json .back <<< "$answer")"
  line=$(the_line '.back?.message')
  # A release asks the real GitHub, which now and then answers a shared address with nothing.
  [[ $line == "sudo install "* ]] || { finding "Botkins $NEW showed no line to run: $answer"; return 0; }
  say "\$ $line"
  if bash -c "$line"; then fail "The line worked, on a release whose package has no such folder."; fi
  say "It fails, as on a person's computer."
}

# Waits for the job that goes back to end, when it was started after $1; $2 is "undone" where it has to fail. systemd
# forgets an instance of a template once it has ended well, its start time and result with it, so its journal is what
# says how it went.
back_ran() {
  local unit=botkins-update@back.service said
  within 720 bash -c "sudo journalctl --no-pager -o cat --since '$1' -u $unit | grep -qE '^Finished |Failed with result'" || { logs; fail "The job that goes back did not run to an end."; }
  said=$(sudo journalctl --no-pager -o cat --since "$1" -u "$unit")
  printf '%s\n' "$said" | grep -v -E '^ +at |^file:|^ *throw |^ *\^|^Node\.js ' | tail -n 8
  if [ "${2:-}" = undone ]; then
    # The updater sees the restart by hand as another InvocationID, or its `is-active` meets the service while
    # it is stopping. Either way its health check fails and it puts the version before back.
    grep -qE "The new Botkins service restarted during its health check|Command failed: systemctl is-active --quiet botkins\.service" <<< "$said" && grep -q "Failed with result" <<< "$said" || { logs; fail "The updater did not put the version before back."; }
  else
    grep -q "^Finished " <<< "$said" || { logs; fail "The job that goes back failed."; }
  fi
}

# The app says which line to run, that line is run as it is, and the app's button goes back to $1.
# $2 is the latest release while this runs.
go_back_line() {
  local earlier=$1 stable=$2 next answer line pressed since automatic=false from=/opt/botkins/current/$SERVICE_DIR
  # A preview after both. Only the stand-in GitHub ever has it, as a name and a list of files.
  next=${NEW%.*}.$((${NEW##*.} + 1))-preview.1
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || fail "This step starts on $NEW."
  mkdir -p "$MOVE/releases/v$next"
  printf '%064d  botkins-desktop-%s.tar.gz\n' 0 "$next$SUFFIX" > "$MOVE/releases/v$next/SHA256SUMS"
  : > "$MOVE/releases/v$next/SHA256SUMS.asc"
  local releases=("$OLD" 0.18.3)
  [ "$stable" = 0.18.3 ] || releases+=("$stable")
  publish "${releases[@]}" "$next:prerelease"
  hijack_on
  app_start "$NEW"
  auto_switch false

  step "Something is written under $NEW"
  chats Nova "Written under the Rust version"
  bk tasks add "Under Rust" --bot Nova --project Site
  sleep 20
  snapshot 3-new

  step "What $NEW says of going back, with the helper that is on the computer"
  ! grep -q helperVersion /usr/local/libexec/botkins-update-helper.mjs || fail "The helper here is not an old one."
  look
  say "Going back: $(json .back <<< "$answer")"
  [ "$(json '.back?.version' <<< "$answer")" = "$earlier" ] || fail "Going back to $earlier is not offered: $answer"
  [ "$(json '.back?.canInstall' <<< "$answer")" != true ] || fail "A button to go back is offered, which the old helper cannot do."
  line=$(the_line '.back?.message')
  [[ $line == "sudo install -m 0644 $from/botkins-update-helper.mjs /usr/local/libexec/botkins-update-helper.mjs" ]] || fail "No line to run: $line"

  step "A preview, before the line"
  preview_switch true
  look
  [ "$(json .latest <<< "$answer")" = "$next" ] && [ "$(json .canInstall <<< "$answer")" != true ] && [[ $(json .message <<< "$answer") == *"$line"* ]] || fail "The preview $next is not refused with the line: $answer"
  preview_switch false

  step "The line, run as the app shows it"
  say "\$ $line"
  bash -c "$line" || fail "The line that the app shows does not work."
  grep -q "^export const helperVersion = " /usr/local/libexec/botkins-update-helper.mjs || fail "The helper is still the old one."

  step "The preview, after the line"
  preview_switch true
  look
  [ "$(json .latest <<< "$answer")" = "$next" ] && [ "$(json .canInstall <<< "$answer")" = true ] || fail "The preview $next is not offered: $answer"
  preview_switch false
  look
  [ "$(json .latest <<< "$answer")" != "$next" ] || fail "With preview builds off, $next is offered: $answer"

  step "The button, pressed once"
  publish "${releases[@]}"
  # With automatic updates on, going back says that it switches them off.
  if [ "$NEW" = "$stable" ]; then automatic=true; auto_switch true; fi
  look
  [ "$(json '.back?.version' <<< "$answer")" = "$earlier" ] && [ "$(json '.back?.canInstall' <<< "$answer")" = true ] || fail "With the newer helper there is no button to go back: $answer"
  # While $NEW is not the latest release, the helper asks the real GitHub. Else only the stand-in calls it
  # the latest, and has $earlier as it was published. Either way the computer's own release key checks it.
  [ "$NEW" = "$stable" ] || hijack_off
  since=$(now)
  pressed=$(press_back) || { logs; fail "The window did not take the press."; }
  say "$pressed"
  [ "$(json .pressed <<< "$pressed")" = "Go back to $earlier" ] || { logs; fail "There is no button \"Go back to $earlier\" in Settings."; }
  [[ $(json .asked <<< "$pressed") == *"Go back to Botkins $earlier and restart?"* ]] || fail "The press was not asked about first."
  [ "$automatic" = false ] || [[ $(json .asked <<< "$pressed") == *"stops installing updates by itself"* ]] || fail "The question does not say that automatic updates end."
  back_ran "$since"
  [ "$(current)" = "/opt/botkins/botkins-desktop-$earlier$SUFFIX" ] || { logs; fail "current is $(current)."; }
  app_up "$earlier"
  [ "$(systemctl is-active botkins.service)" = active ] || fail "The service is not up."
  say "botkins.service is $(systemctl is-active botkins.service) and runs Botkins $(version_of); current -> $(current)"

  step "$earlier has everything, and is used"
  snapshot 4-back
  same 3-new 4-back --hosts
  # The first snapshot is 0.18.2's. 0.18.3 drops preferences.harness and harnessEngine itself, as every host after
  # 0.18.2 does (one harness, so no choice is shown), so --hosts leaves them out of the comparison with it.
  local hosts=()
  [ "$earlier" = "$OLD" ] || hosts=(--hosts)
  same 1-old 4-back --added "${hosts[@]}"
  says_in_chats 4-back "Said before the update"
  says_in_chats 4-back "Written under the Rust version"
  grep -q '"Under Rust"' "$MOVE/snap/4-back/tasks.json" || fail "The task made under $NEW is not there."
  say "Bots: $(node -e 'const v=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log((Array.isArray(v)?v:v.bots).map(b=>b.name).join(", "))' "$MOVE/snap/4-back/bots.json"); chats: $(ls "$MOVE/snap/4-back"/messages-*.json | wc -l); the task made under $NEW is there."
  chats Nova "Said after going back"
  phone_chats "And from the phone, after going back"
  sleep 60
  [ "$(json .auto <<< "$(update_status)")" = false ] || fail "Automatic updates are on, on $earlier: $(update_status)"
  say "Automatic updates are off on $earlier."
  version_is "$earlier" && [ "$(current)" = "/opt/botkins/botkins-desktop-$earlier$SUFFIX" ] || fail "$earlier did not stay."

  step "A preview, on $earlier"
  # 0.18.2 trusts the stand-in's certificate and is shown the preview. The released 0.18.3 does not, so it
  # asks the real GitHub, which has no preview after it.
  if [ "$earlier" = "$OLD" ]; then
    publish "${releases[@]}" "$next:prerelease"
    hijack_on
  else
    hijack_off
  fi
  app_start "$earlier"
  preview_switch true
  look
  [ "$earlier" != "$OLD" ] || { [ "$(json .latest <<< "$answer")" = "$next" ] && [ "$(json .canInstall <<< "$answer")" = true ]; } || fail "$earlier is not offered the preview $next: $answer"
  preview_switch false
  hijack_off
}

# Going back that the updater undoes. The service is restarted while the updater watches $OLD come up, so it takes
# $OLD for a version that didn't stay up and puts $NEW back. Automatic updates are then as they were before the
# press ($1: on or off).
go_back_undone() {
  local were=$1 wanted=false answer pressed since before
  [ "$were" = off ] || wanted=true
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || fail "This step starts on $NEW."
  publish "$OLD" 0.18.3 "$NEW"
  hijack_on
  app_start "$NEW"
  auto_switch "$wanted"
  auto_is() { [ "$(json .auto <<< "$(update_status)")" = "$wanted" ]; }
  auto_is || fail "Automatic updates could not be switched $were: $(update_status)"
  step "Go back with automatic updates $were, and restart the service while the updater watches $OLD"
  snapshot 5-before
  look
  [ "$(json '.back?.version' <<< "$answer")" = "$OLD" ] && [ "$(json '.back?.canInstall' <<< "$answer")" = true ] || fail "No button to go back to $OLD: $answer"
  since=$(now)
  before=$(systemctl show botkins.service -p InvocationID --value)
  pressed=$(press_back) || { logs; fail "The window did not take the press."; }
  say "$pressed"
  [ "$(json .pressed <<< "$pressed")" = "Go back to $OLD" ] || { logs; fail "There is no button \"Go back to $OLD\" in Settings."; }
  # The updater has switched to $OLD and started it: from here it watches for a minute.
  within 600 bash -c "[ \"\$(sudo readlink /opt/botkins/current)\" = /opt/botkins/botkins-desktop-$OLD$SUFFIX ] && [ \"\$(systemctl show botkins.service -p InvocationID --value)\" != $before ] && systemctl is-active -q botkins.service" || { logs; fail "The updater never started $OLD."; }
  sleep 10
  say "$OLD is started and watched. The service is restarted once, by hand."
  sudo systemctl restart botkins.service
  back_ran "$since" undone
  [ "$(current)" = "/opt/botkins/botkins-desktop-$NEW$SUFFIX" ] || { logs; fail "current is $(current)."; }
  app_up "$NEW"
  [ "$(systemctl is-active botkins.service)" = active ] || fail "The service is not up."
  say "botkins.service is $(systemctl is-active botkins.service) and runs Botkins $(version_of); current -> $(current)"
  within 60 auto_is || fail "Automatic updates were $were before the press, and with $NEW back they are not: $(update_status)"
  sleep 30
  auto_is || fail "Automatic updates did not stay $were: $(update_status)"
  say "Automatic updates are $were on $NEW, as before the press: $(update_status)"
  snapshot 6-undone
  same 5-before 6-undone --added --hosts
  says_in_chats 6-undone "Said before the update"
  chats Nova "Said after the go-back was undone"
  hijack_off
}

action=$1
shift
case $action in
  install) install_old ;;
  lanes) lanes ;;
  update) update ;;
  back) back ;;
  forward) forward ;;
  later) later ;;
  again) again ;;
  cut) power_cut "$@" ;;
  by-hand) by_hand "$@" ;;
  by-update) by_update "$@" ;;
  released-line) released_line ;;
  go-back-line) go_back_line "$@" ;;
  go-back-undone) go_back_undone "$@" ;;
  logs) logs ;;
  *) fail "Unknown step $action" ;;
esac
