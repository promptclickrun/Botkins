#!/usr/bin/env bash
# The desktop app from its tar.gz, run by a systemd system service, with the root helper and the
# `botkins-update` units that update it (desktop/linux-service/README.md). HELPER=old installs the
# helper and units that came with 0.18.2, as computers have them; HELPER=checkout the ones of this
# checkout.
#
#   desktop.sh install | lanes | update | back | forward | later | again | cut <download|unpack|restart>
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

# The new version on a computer that never had Botkins.
clean() {
  app_packages
  step "Botkins $NEW from its tar.gz, installed as linux-service/README.md says"
  sudo install -d -m 0755 /opt/botkins
  sudo tar --no-same-owner -xzf "$MOVE/releases/v$NEW/botkins-desktop-$NEW$SUFFIX.tar.gz" -C /opt/botkins
  sudo ln -sfn "/opt/botkins/botkins-desktop-$NEW$SUFFIX" /opt/botkins/current
  sudo chown root:root /opt/botkins/current/chrome-sandbox
  sudo chmod 4755 /opt/botkins/current/chrome-sandbox
  app_service /opt/botkins/current/botkins-desktop
  app_start "$NEW"
  first_run
  fill
  app_doctor
  snapshot 1-clean
  says_in_chats 1-clean "Said before the update"
  app_start "$NEW"
  chats Nova "Said after the second start"
  phone_chats "And from the phone, after the second start"
}

# The published Docker image of the same version, run by its own Compose file, used from this app as another computer.
with_docker() {
  local image=ghcr.io/promptclickrun/botkins:$NEW code chat reply
  step "The Docker host of $NEW, as its Compose file runs it"
  within 2700 docker manifest inspect "$image" > /dev/null 2>&1 || fail "There is no image of $NEW yet."
  # The app on this machine has 47610 for its own phones.
  compose() { BOTKINS_VERSION=$NEW BOTKINS_BIND_PORT=47620 docker compose -p move-docker -f "$desktop/docker-compose.yml" "$@"; }
  # The image that is published, never one built here.
  docker pull --quiet "$image"
  compose up -d --no-build
  there() { compose exec -T botkins botkins "$@"; }
  within 120 there status --json > /dev/null 2>&1 || { compose logs | tail -n 40; fail "The container does not serve."; }
  [ "$(there --version)" = "$NEW" ] || fail "The container runs $(there --version)."
  local gateway
  gateway=$(docker network inspect move-docker_default --format '{{(index .IPAM.Config 0).Gateway}}')
  there providers set openai-api --base-url "http://$gateway:$MODEL_PORT/v1" --api completions --model botkins-test-model=completions --yes
  printf 'made-up-provider-key' | there providers login openai-api
  there bots add Cora --role Helper --instructions "Be brief." --model "$MODEL"
  step "The app on this computer connects to it"
  app_up "$NEW"
  code=$(there pair --json | json .code)
  win "window.botkins.pairRemoteHost({ address: '127.0.0.1:47620', code: '$code' }).then((host) => window.botkins.useRemoteHost(host.id)).then(() => true)" > /dev/null || fail "The app could not connect to the container."
  online() { [ "$(win "window.botkins.snapshot().then((state) => state.remote?.using?.state)")" = '"online"' ]; }
  within 60 online || fail "The container is not online in the app: $(win "window.botkins.snapshot().then((state) => state.remote)")"
  [ "$(win "window.botkins.snapshot().then((state) => state.bots.map((bot) => bot.name).join())")" = '"Cora"' ] || fail "The app does not show the container's bot."
  chat=$(win "(async () => { const state = await window.botkins.snapshot(); const bot = state.bots[0].id; const chat = state.chats.find((one) => one.botId === bot)?.id ?? await window.botkins.createChat(bot).then((made) => made?.id ?? made); await window.botkins.send(chat, 'Hello from the app to the container'); return chat; })()" | json "")
  answered() { win "window.botkins.snapshot().then((state) => JSON.stringify(state.chats.find((one) => one.id === '$chat')?.messages ?? []))" | grep -q "stand-in model"; }
  within 120 answered || { win "window.botkins.snapshot().then((state) => state.chats)" | cut -c1-1500; fail "The container's bot did not answer in the app."; }
  # Kept by the container, not by the app's own computer.
  reply=$(there chats messages "$chat" --json)
  grep -q "Hello from the app to the container" <<< "$reply" || fail "The container does not have the chat."
  say "The app chatted with a bot of the Docker host."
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

action=$1
shift
case $action in
  install) install_old ;;
  clean) clean ;;
  docker) with_docker ;;
  lanes) lanes ;;
  update) update ;;
  back) back ;;
  forward) forward ;;
  later) later ;;
  again) again ;;
  cut) power_cut "$@" ;;
  logs) logs ;;
  *) fail "Unknown step $action" ;;
esac
