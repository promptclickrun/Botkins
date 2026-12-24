#!/usr/bin/env bash
# The AppImage, which a person replaces by hand: the new file in the old one's place, on the same data.
#
#   appimage.sh install | lanes | byhand | back
. "$(dirname "$0")/lib.sh"
. "$here/app.sh"

IMAGE=$APPHOME/Botkins.AppImage
put() {
  sudo install -o "$APPUSER" -g "$APPUSER" -m 755 "$MOVE/releases/v$1/Botkins-$1$SUFFIX.AppImage" "$IMAGE"
}

install_old() {
  app_packages libfuse2t64
  # An AppImage can't have a sandbox helper of root's, so Chromium's sandbox needs user namespaces, which
  # this system keeps to programs with a profile. That is so for every version of the AppImage.
  sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0 2> /dev/null || true
  step "Botkins $OLD, the AppImage"
  put "$OLD"
  app_service "$IMAGE"
  app_start "$OLD"
  first_run
  fill
  app_doctor
  snapshot 1-old
}

lanes() {
  hijack_on
  app_start "$OLD"
  local preview answer
  step "0.18.3 is a prerelease: the AppImage is not offered it"
  publish "$OLD" "$NEW:prerelease"
  for preview in false true; do
    preview_switch "$preview"
    say "Preview builds $preview"
    look
    [ "$(json .latest <<< "$answer")" != "$NEW" ] && [ "$(json .status <<< "$answer")" = current ] || fail "0.18.2 was offered a prerelease with preview builds $preview: $answer"
  done
  step "0.18.3 is promoted: the AppImage is told of it, and leaves the download to the person"
  publish "$OLD" "$NEW"
  for preview in true false; do
    preview_switch "$preview"
    say "Preview builds $preview"
    look
    [ "$(json .latest <<< "$answer")" = "$NEW" ] && [ "$(json .status <<< "$answer")" = available ] || fail "0.18.2 is not told of the promoted $NEW with preview builds $preview: $answer"
    [ "$(json .canInstall <<< "$answer")" != true ] || fail "The AppImage offers to install by itself."
  done
  hijack_off
}

byhand() {
  step "The new AppImage in the old one's place, started on the same data"
  app_stop
  put "$NEW"
  local since
  since=$(now)
  app_start "$NEW"
  lost_calls "$since"
  data_listing
  snapshot 2-new
  same 1-old 2-new --hosts
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  app_doctor
  step "What 0.18.3 says of updates in an AppImage"
  local answer
  answer=$(update_status)
  say "$answer"
  [ "$(json .back?.canInstall <<< "$answer")" != true ] || fail "A button to go back is offered, which an AppImage cannot do."
}

back() {
  step "Something is written under the Rust version"
  chats Nova "Written under the Rust version"
  bk tasks add "Under Rust" --bot Nova --project Site
  sleep 20
  snapshot 3-new
  step "Back to $OLD by hand: its file in place again"
  app_stop
  put "$OLD"
  app_start "$OLD"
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
  auto_switch true 2> /dev/null || say "(no automatic updates in an AppImage)"
  local answer sum
  sum=$(sudo sha256sum "$IMAGE" | cut -c1-64)
  sleep 90
  look
  [ "$(sudo sha256sum "$IMAGE" | cut -c1-64)" = "$sum" ] && version_is "$OLD" || fail "The AppImage replaced itself."
  say "It says $NEW is there, and changes nothing by itself."
  hijack_off
}

action=$1
case $action in
  install) install_old ;;
  lanes) lanes ;;
  byhand) byhand ;;
  back) back ;;
  logs) logs ;;
  *) fail "Unknown step $action" ;;
esac
