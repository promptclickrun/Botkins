#!/usr/bin/env bash
# The signed packages of a release on one of GitHub's Macs, as people get them. Nothing in either
# version is changed: the files are the release's own, and the old version checks the real signature.
# A stand-in GitHub on this machine (move-from-0.18.2/fake-github.mjs) says which release is the
# latest, so what a promotion will do is seen before it.
#
#   mac.sh app-update   the published old app is given what a person has, and updates itself
#   mac.sh app-clean    the new app on a Mac that never had Botkins
#   mac.sh terminal     the terminal host: the old version by its install.sh, then `botkins update`
#   mac.sh terminal-real  the same from one Rust version to the next, all of it from the real GitHub (the host of
#                       0.18.3 trusts no stand-in's certificate). While the new version is a prerelease, previews are on.
#   mac.sh app-preview  a preview build in the person's own Applications, under another name: a copy of
#                       app and data, the update, back in both ways, and forward again. Real GitHub only.
#
# OLD_VERSION and NEW_VERSION name the releases. For GitHub's Macs only: it writes to /Applications,
# /etc/hosts and the system's trust settings.
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "Only on GitHub's own machines."; exit 2; }
export OLD_VERSION=${OLD_VERSION:-0.18.2} NEW_VERSION=${NEW_VERSION:-0.18.3}
. "$(dirname "$0")/../move-from-0.18.2/lib.sh"
. "$here/app.sh"

RELEASES=https://github.com/promptclickrun/Botkins/releases/download
APP=/Applications/Botkins.app
[ "${1:-}" != app-preview ] || APP="$HOME/Applications/Botkins Rust.app"
DATA="$HOME/Library/Application Support/Botkins"
PORT=9333
HAS_CONFIG=0
CA=$MOVE/tls/ca.pem
# curl's own list with that certificate added: the installer takes Node.js from its own site.
BUNDLE=$MOVE/tls/bundle.pem
TEAM=
ANY_CERTIFICATE=

# ── What a Mac has not, or calls otherwise ─────────────────────────────────────────────────────

timeout() { shift; "$@"; }
sha256sum() { shasum -a 256 "$@"; }
hijack_on() {
  hijack_off
  printf '127.0.0.1 github.com api.github.com # botkins-move\n' | sudo tee -a /etc/hosts > /dev/null
  forget_names
}
hijack_off() {
  sudo sed -i '' '/# botkins-move$/d' /etc/hosts
  forget_names
}
forget_names() { sudo dscacheutil -flushcache; sudo killall -HUP mDNSResponder 2> /dev/null || true; }
bk() { BOTKINS_SOCKET="$DATA/run/botkins.sock" DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0 "$DATA/run/bin/botkins" "$@"; }

app_processes() { pgrep -f "^$APP/Contents/MacOS/" || true; }
installed_version() { defaults read "$APP/Contents/Info.plist" CFBundleShortVersionString 2> /dev/null || true; }
# Started as the Dock starts it, by the system's own `open`.
app_open() { open -a "$APP" --args "--remote-debugging-port=$PORT" "--remote-allow-origins=*" $ANY_CERTIFICATE; }
app_quit() {
  local pid
  for pid in $(app_processes); do kill -TERM "$pid" 2> /dev/null || true; done
  within 60 bash -c "! pgrep -f '^$APP/Contents/' > /dev/null" || { ps -axo pid,args | grep "$APP" | grep -v grep; fail "The app did not end."; }
}
logs() {
  say "── the app: $(installed_version)"
  ps -axo pid=,ppid=,etime=,args= | grep -E "Botkins|ShipIt" | grep -v grep | cut -c1-220 || true
  say "── the host's log"
  tail -n 60 "$DATA/logs/host.log" 2> /dev/null | cut -c1-260 || true
  ls -la "$DATA" "$DATA/run" "$DATA/run/bin" "$DATA/logs" 2> /dev/null || true
  say "── the update"
  tail -n 40 "$HOME"/Library/Caches/*.ShipIt/ShipIt_stderr.log 2> /dev/null || true
  tail -n 30 "$MOVE/github.log" 2> /dev/null || true
  tail -n 20 "$MOVE/github.out" 2> /dev/null || true
  screencapture -x "$MOVE/screen.png" 2> /dev/null || true
}
app_up() {
  within 180 version_is "$1" || { logs; bk status --json 2>&1 | head -c 2000 || true; fail "The app does not run Botkins $1 (it says \"$(version_of || true)\")."; }
  say "Running: Botkins $1, in the app."
}
window_up() { win "window.botkins.snapshot().then(() => true)" > /dev/null || { logs; fail "The app's window does not answer."; }; say "Its window answers."; }

# ── The releases ───────────────────────────────────────────────────────────────────────────────

# take <version> <file…>: the published files, their signature and checksums checked with the
# release key that this checkout holds.
take() {
  local version=$1 file folder status
  shift
  folder=$MOVE/releases/v$version
  mkdir -p "$folder"
  for file in SHA256SUMS SHA256SUMS.asc botkins-release.asc install.sh "$@"; do
    curl -fsSL --retry 3 -o "$folder/$file" "$RELEASES/v$version/$file" || fail "$file of $version could not be downloaded."
  done
  mkdir -p -m 700 "$MOVE/gnupg-real"
  gpg --batch --quiet --homedir "$MOVE/gnupg-real" --yes --dearmor --output "$MOVE/gnupg-real/release.gpg" "$desktop/desktop/linux-service/botkins-release.asc"
  status=$(cd "$folder" && gpgv --homedir "$MOVE/gnupg-real" --status-fd 1 --keyring "$MOVE/gnupg-real/release.gpg" SHA256SUMS.asc SHA256SUMS 2> /dev/null) || fail "$version does not have a good signature."
  grep -q "^\[GNUPG:\] VALIDSIG $REAL_KEY " <<< "$status" || fail "$version is not signed by the Botkins release key."
  for file in "$@"; do
    if grep -q "  $file\$" "$folder/SHA256SUMS"; then
      grep -q "^$(sha256sum "$folder/$file" | cut -d' ' -f1)  $file\$" "$folder/SHA256SUMS" || fail "$file of $version is not the file that was signed."
    else
      # The Mac app's files are not in that list: Apple's signature is in the app itself (system_accepts).
      [ "sha256:$(sha256sum "$folder/$file" | cut -d' ' -f1)" = "$(gh api "repos/promptclickrun/Botkins/releases/tags/v$version" --jq ".assets[] | select(.name == \"$file\") | .digest")" ] || fail "$file of $version is not the file that GitHub has."
      say "$file is the file that GitHub has."
    fi
  done
  say "Botkins $version: its checksums are signed by the release key, and the files are the published ones."
}
# What `open` starts gets this shell's environment, and an app that finds GitHub's token signs in to Copilot with it.
no_token() { unset GH_TOKEN GITHUB_TOKEN; }
app_files() { printf '%s\n' "Botkins-$1-arm64-mac.zip" "Botkins-$1-arm64-mac.zip.blockmap" latest-mac.yml; }

stand_ins() {
  step "The stand-in GitHub, its certificate in the system's store, and the stand-in model"
  mkdir -p "$MOVE/tls" "$MOVE/snap"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout "$MOVE/tls/ca.key" -out "$CA" -days 2 -subj "/CN=Botkins move test authority" \
    -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2> /dev/null
  openssl req -newkey rsa:2048 -nodes -keyout "$MOVE/tls/server.key" -out "$MOVE/tls/server.csr" -subj "/CN=github.com" 2> /dev/null
  printf 'subjectAltName=DNS:github.com,DNS:api.github.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > "$MOVE/tls/ext"
  openssl x509 -req -in "$MOVE/tls/server.csr" -CA "$CA" -CAkey "$MOVE/tls/ca.key" -CAcreateserial -out "$MOVE/tls/server.pem" -days 2 -extfile "$MOVE/tls/ext" 2> /dev/null
  cat /etc/ssl/cert.pem "$CA" > "$BUNDLE"
  # Without the first the system asks on screen before it takes a certificate. Where it refuses both, the old app is
  # started so that it takes any certificate: what is downloaded is checked by its checksum and by Apple's signature.
  if sudo security authorizationdb write com.apple.trust-settings.admin allow && sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain "$CA"; then
    say "The certificate is trusted by the system."
  else
    say "The system takes no certificate without asking on screen."
    ANY_CERTIFICATE=--ignore-certificate-errors
  fi
  # Node reads no system store: what the old version asks with Node's fetch needs this name.
  launchctl setenv NODE_EXTRA_CA_CERTS "$CA"
  launchctl setenv DO_NOT_TRACK 1
  launchctl setenv BOTKINS_TELEMETRY 0
  export NODE_EXTRA_CA_CERTS=$CA DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0
  publish "$OLD"
  sudo nohup "$(command -v node)" "$here/fake-github.mjs" "$MOVE/releases" "$MOVE/tls/server.pem" "$MOVE/tls/server.key" "$MOVE/github.log" 443 > "$MOVE/github.out" 2>&1 < /dev/null &
  nohup node "$desktop/test/terminal-e2e/model.mjs" "$MODEL_PORT" > "$MOVE/model.log" 2>&1 < /dev/null &
  within 30 nc -z 127.0.0.1 "$MODEL_PORT" || { cat "$MOVE/model.log"; fail "The stand-in model did not start."; }
  hijack_on
  within 30 curl -fsS --cacert "$CA" -o /dev/null https://github.com/promptclickrun/Botkins/releases.atom || { cat "$MOVE/github.out"; fail "The stand-in GitHub does not answer."; }
  say "The latest release is here: $(curl -sI --cacert "$CA" -o /dev/null -w '%{redirect_url}' https://github.com/promptclickrun/Botkins/releases/latest)"
  hijack_off
}

# What macOS itself says of the app that is installed: signed whole, notarized, by whom.
system_accepts() {
  codesign --verify --deep --strict "$APP" || fail "The signature of $(installed_version) is not whole."
  spctl --assess --type execute --verbose=2 "$APP" 2>&1 | tee "$MOVE/assess.txt"
  grep -q "accepted" "$MOVE/assess.txt" && grep -q "Notarized Developer ID" "$MOVE/assess.txt" || fail "macOS does not accept $(installed_version)."
  xcrun stapler validate -q "$APP" || fail "No notarization ticket is stapled to $(installed_version)."
  local team
  team=$(codesign -dv "$APP" 2>&1 | sed -n 's/^TeamIdentifier=//p')
  [ -z "$TEAM" ] || [ "$TEAM" = "$team" ] || fail "$(installed_version) is signed by another team."
  TEAM=$team
  [ -n "$team" ] && [ "$team" != "not set" ] || fail "No team signed $(installed_version)."
  say "Signed whole, notarized, and by one and the same team."
}
put_app() {
  rm -rf "$APP" "$MOVE/unzipped"
  mkdir -p "$(dirname "$APP")"
  ditto -x -k "$MOVE/releases/v$1/Botkins-$1-arm64-mac.zip" "$MOVE/unzipped"
  mv "$MOVE/unzipped/Botkins.app" "$APP"
  [ "$(installed_version)" = "$1" ] || fail "The zip of $1 holds $(installed_version)."
  system_accepts
}

app_update() {
  step "The published files"
  # shellcheck disable=SC2046
  take "$OLD" $(app_files "$OLD")
  # shellcheck disable=SC2046
  take "$NEW" $(app_files "$NEW")
  no_token
  stand_ins
  step "Botkins $OLD from its zip, in Applications"
  put_app "$OLD"
  app_open
  app_up "$OLD"
  window_up
  first_run
  fill
  snapshot 1-old

  step "$NEW is the latest release now, and the person presses Update in the window"
  hijack_on
  publish "$OLD" "$NEW"
  local answer
  look
  [ "$(json .latest <<< "$answer")" = "$NEW" ] && [ "$(json .status <<< "$answer")" = available ] && [ "$(json .canInstall <<< "$answer")" = true ] || { logs; fail "$OLD is not offered $NEW: $answer"; }
  win "window.botkins.installAppUpdate().then((state) => state, (error) => ({ error: error.message }))" || say "(the window closed as the app restarted)"
  within 600 version_is "$NEW" || { say "Update status: $(update_status 2>&1 || true)"; logs; bk status 2>&1 | head -n 40 || true; fail "The app did not come back as $NEW: the bundle is $(installed_version)."; }
  hijack_off
  [ "$(installed_version)" = "$NEW" ] || fail "Applications holds $(installed_version)."
  say "Botkins $NEW runs, started by the update itself."
  system_accepts

  step "It keeps the chats, bots, keys and settings, and it is used"
  ls -l "$DATA" "$DATA/data"
  snapshot 2-new
  same 1-old 2-new --hosts
  says_in_chats 2-new "Said before the update"
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  app_doctor

  step "Quit and opened again"
  app_quit
  ANY_CERTIFICATE=
  app_open
  app_up "$NEW"
  window_up
  snapshot 3-again
  says_in_chats 3-again "Said after the update"
  chats Nova "Said after the second start"
  phone_chats "And from the phone, after the second start"
  app_quit
  say "MAC APP, $OLD to $NEW: PASSED"
}

app_clean() {
  step "The published files"
  # shellcheck disable=SC2046
  take "$NEW" $(app_files "$NEW")
  no_token
  mkdir -p "$MOVE/snap"
  nohup node "$desktop/test/terminal-e2e/model.mjs" "$MODEL_PORT" > "$MOVE/model.log" 2>&1 < /dev/null &
  within 30 nc -z 127.0.0.1 "$MODEL_PORT" || fail "The stand-in model did not start."
  [ ! -e "$DATA" ] || fail "This machine has Botkins data already."
  step "Botkins $NEW from its zip, on a Mac that never had it"
  put_app "$NEW"
  local started=$SECONDS
  app_open
  app_up "$NEW"
  window_up
  say "Up after $((SECONDS - started)) seconds."
  [ "$(win "window.botkins.snapshot().then((state) => state.settings.aiSharing ?? 'not asked')")" != '"allow"' ] || fail "AI sharing is on before anybody was asked."
  first_run
  fill
  snapshot 1-new
  says_in_chats 1-new "Said before the update"
  says_in_chats 1-new "Hello from the phone"
  app_doctor
  step "Quit and opened again"
  app_quit
  app_open
  app_up "$NEW"
  window_up
  chats Nova "Said after the second start"
  phone_chats "And from the phone, after the second start"
  app_quit
  say "MAC APP, a clean $NEW: PASSED"
}

terminal() {
  local name=botkins-terminal
  step "The published files"
  take "$OLD" "$name-$OLD-macos-arm64.tar.gz"
  take "$NEW" "$name-$NEW-macos-arm64.tar.gz"
  no_token
  stand_ins
  HAS_CONFIG=1
  local program=$HOME/.local/bin/botkins
  bk() { "$program" "$@"; }
  step "Botkins $OLD, installed by its own install.sh"
  hijack_on
  publish "$OLD"
  curl -fsSL --cacert "$CA" https://github.com/promptclickrun/Botkins/releases/latest/download/install.sh > "$MOVE/install.sh"
  CURL_CA_BUNDLE=$BUNDLE sh "$MOVE/install.sh" < /dev/null
  hijack_off
  within 150 version_is "$OLD" || { bk status || true; fail "The service does not run $OLD."; }
  bk relay off
  bk config set link.addresses 127.0.0.1
  bk config set updates.auto false
  bk service restart --yes
  within 150 version_is "$OLD" || fail "The service does not run $OLD."
  fill
  snapshot 1-old
  step "$NEW is the latest release now: \`botkins update\`"
  hijack_on
  publish "$OLD" "$NEW"
  local out
  out=$(CURL_CA_BUNDLE=$BUNDLE bk update) || { say "$out"; fail "botkins update failed."; }
  say "$out"
  [[ $out == *"Botkins $NEW is installed (it was $OLD)"* ]] || fail "botkins update did not say that it installed $NEW."
  within 150 version_is "$NEW" || { bk status || true; fail "The service does not run $NEW."; }
  hijack_off
  snapshot 2-new
  same 1-old 2-new --hosts
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  app_doctor
  say "MAC TERMINAL HOST, $OLD to $NEW: PASSED"
}

terminal_real() {
  local latest out before pid log="$HOME/Library/Application Support/Botkins Terminal/logs"
  local program=$HOME/.local/bin/botkins job
  job=gui/$(id -u)/app.botkins.terminal
  bk() { "$program" "$@"; }
  service() { launchctl print "$job" 2> /dev/null | awk -v want="$1" '$1 == want && $2 == "=" { print $3; exit }'; }
  step "The published files"
  take "$OLD" "botkins-terminal-$OLD-macos-arm64.tar.gz"
  take "$NEW" "botkins-terminal-$NEW-macos-arm64.tar.gz"
  latest=$(curl -fsS --retry 3 https://github.com/promptclickrun/Botkins/releases/latest -o /dev/null -w '%{redirect_url}'); latest=${latest##*/v}
  say "GitHub's latest release is $latest."
  no_token
  mkdir -p "$MOVE/snap"
  nohup node "$desktop/test/terminal-e2e/model.mjs" "$MODEL_PORT" > "$MOVE/model.log" 2>&1 < /dev/null &
  within 30 nc -z 127.0.0.1 "$MODEL_PORT" || { cat "$MOVE/model.log"; fail "The stand-in model did not start."; }
  HAS_CONFIG=1
  step "Botkins $OLD, installed by its own install.sh"
  sh "$MOVE/releases/v$OLD/install.sh" --version "$OLD" < /dev/null
  within 150 version_is "$OLD" || { bk status || true; fail "The service does not run $OLD."; }
  bk relay off
  bk config set link.addresses 127.0.0.1
  bk config set updates.auto false
  [ "$latest" = "$NEW" ] || bk config set updates.preview on
  bk service restart --yes
  within 150 version_is "$OLD" || fail "The service does not run $OLD."
  fill
  snapshot 1-old
  before=$(service pid)
  step "\`botkins update\` from $OLD, with the updater of $OLD"
  out=$(bk update < /dev/null) || { say "$out"; tail -n 40 "$log"/* 2> /dev/null || true; fail "botkins update failed."; }
  say "$out"
  within 150 version_is "$NEW" || { bk status || true; fail "The service does not run $NEW."; }
  pid=$(service pid)
  say "launchd: state $(service state), process $pid (was $before), started $(service runs) times."
  [ -n "$pid" ] && [ "$pid" != "$before" ] || fail "The service is still the process from before."
  snapshot 2-new
  if [[ $OLD == 0.18.2-preview.* ]]; then same 1-old 2-new --hosts "${NEW_DEFAULTS[@]}"; else same 1-old 2-new --hosts; fi
  step "It stays up"
  for _ in 1 2 3 4 5 6 7 8 9; do sleep 10; [ "$(service pid)" = "$pid" ] || { tail -n 40 "$log"/* 2> /dev/null || true; fail "The service of $NEW did not stay up."; }; done
  version_is "$NEW" || fail "The service does not answer as $NEW, it says \"$(version_of || true)\"."
  out=$(bk --version | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+[-.a-z0-9]*' | head -n 1)
  [ "$out" = "$NEW" ] || fail "The command is $out after the update, not $NEW."
  say "The same process for 90 seconds, it answers as $NEW, and the command is $out."
  chats Nova "Said after the update"
  phone_chats "And from the phone, after the update"
  app_doctor
  say "MAC TERMINAL HOST, $OLD to $NEW from the real GitHub: PASSED"
}

# A person who has a preview build. The host of a preview trusts no stand-in's certificate, so all of this asks the real GitHub:
# before the promotion the new version is put in place by hand, after it the app updates itself.
app_preview() {
  local latest copies=$HOME/before-$NEW
  step "The published files"
  # shellcheck disable=SC2046
  take "$OLD" $(app_files "$OLD")
  # shellcheck disable=SC2046
  take "$NEW" $(app_files "$NEW")
  latest=$(gh api repos/promptclickrun/Botkins/releases/latest --jq .tag_name)
  say "The latest release on GitHub: $latest"
  no_token
  launchctl setenv DO_NOT_TRACK 1
  launchctl setenv BOTKINS_TELEMETRY 0
  mkdir -p "$MOVE/snap"
  nohup node "$desktop/test/terminal-e2e/model.mjs" "$MODEL_PORT" > "$MOVE/model.log" 2>&1 < /dev/null &
  within 30 nc -z 127.0.0.1 "$MODEL_PORT" || fail "The stand-in model did not start."

  step "Botkins $OLD as $APP"
  put_app "$OLD"
  app_open
  app_up "$OLD"
  window_up
  first_run
  fill
  snapshot 1-old

  step "Quit, and a copy of the app and of its data"
  app_quit
  mkdir -p "$copies"
  cp -cRp "$APP" "$copies/$(basename "$APP")"
  cp -cRp "$DATA" "$copies/data"
  app_open
  app_up "$OLD"
  window_up

  if [ "$latest" = "v$NEW" ]; then
    step "$NEW is the latest release: the person presses Update in the window"
    local answer
    look
    [ "$(json .latest <<< "$answer")" = "$NEW" ] && [ "$(json .canInstall <<< "$answer")" = true ] || { logs; fail "$OLD is not offered $NEW: $answer"; }
    win "window.botkins.installAppUpdate().then((state) => state, (error) => ({ error: error.message }))" || say "(the window closed as the app restarted)"
    within 600 version_is "$NEW" || { say "Update status: $(update_status 2>&1 || true)"; logs; fail "The app did not come back as $NEW: the bundle is $(installed_version)."; }
    say "Botkins $NEW runs, started by the update itself."
  else
    step "$NEW is not the latest release yet: put in place by hand"
    app_quit
    put_app "$NEW"
    app_open
    app_up "$NEW"
    window_up
  fi
  ls -la "$HOME/Applications"
  [ "$(installed_version)" = "$NEW" ] || fail "$APP is $(installed_version)."
  [ ! -e "$HOME/Applications/Botkins.app" ] && [ ! -e /Applications/Botkins.app ] || fail "The update left a second app."
  system_accepts
  step "It keeps the chats, bots, keys and settings, and it is used"
  snapshot 2-new
  same 1-old 2-new --hosts "${NEW_DEFAULTS[@]}"
  chats Nova "Written under the new version"
  phone_chats "And from the phone, after the update"
  app_doctor
  sleep 20
  snapshot 3-new
  # The update starts the app as macOS does, without the port the test asks its window through: so it is asked here.
  step "Quit and opened again"
  app_quit
  app_open
  app_up "$NEW"
  window_up
  chats Nova "Said after the second start"
  sleep 20
  snapshot 3-new

  step "Back to $OLD: the copy of the app, with the data as it is now"
  app_quit
  mv "$APP" "$MOVE/app-$NEW.app"
  cp -cRp "$copies/$(basename "$APP")" "$APP"
  app_open
  app_up "$OLD"
  window_up
  snapshot 4-back
  same 3-new 4-back --hosts "${NEW_DEFAULTS[@]}"
  says_in_chats 4-back "Written under the new version"
  chats Nova "Said after going back"
  phone_chats "And from the phone, after going back"

  step "Back to $OLD with the copy of the data too"
  app_quit
  mv "$DATA" "$MOVE/data-$NEW"
  cp -cRp "$copies/data" "$DATA"
  app_open
  app_up "$OLD"
  window_up
  snapshot 5-copy
  same 1-old 5-copy --hosts
  chats Nova "Said on the copy"

  step "Forward to $NEW again"
  app_quit
  put_app "$NEW"
  app_open
  app_up "$NEW"
  window_up
  snapshot 6-forward
  says_in_chats 6-forward "Said on the copy"
  chats Nova "Said at the end"
  phone_chats "And from the phone, at the end"
  app_quit
  say "MAC APP, $OLD to $NEW as $APP (latest was $latest): PASSED"
}

case ${1:-} in
  app-preview) app_preview ;;
  app-update) app_update ;;
  app-clean) app_clean ;;
  terminal) terminal ;;
  terminal-real) terminal_real ;;
  logs) logs ;;
  *) fail "mac.sh app-update | app-clean | app-preview | terminal | terminal-real | logs" ;;
esac
