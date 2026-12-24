# shellcheck shell=bash
# Shared by desktop.sh and appimage.sh: the desktop app as a system service under a display nobody
# sees, its window asked over the DevTools port, and its own command line.
APPUSER=bkapp
APPHOME=/home/$APPUSER
# The app's data folder, the same for every version.
DATA=$APPHOME/.config/Botkins
PORT=9333
HAS_CONFIG=0

as_app() (cd / && sudo -u "$APPUSER" env -i HOME=$APPHOME USER=$APPUSER LOGNAME=$APPUSER PATH=/usr/local/bin:/usr/bin:/bin XDG_RUNTIME_DIR=/run/$APPUSER NODE_EXTRA_CA_CERTS="$CA" DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0 "$@")
# Something said in the app's window, as its pages say it; the answer as JSON.
win() { timeout 180 node "$here/cdp.mjs" "$PORT" "$1"; }
# The app's own command line, on the socket of this app.
bk() { as_app env BOTKINS_SOCKET="$DATA/run/botkins.sock" timeout 300 "$DATA/run/bin/botkins" "$@"; }
# The titles of the windows on the display the app runs on: a question nobody can answer shows here.
windows() {
  local server
  server=$(ps -u "$APPUSER" -o args= | grep -m1 -E '(^|/)Xvfb :') || return 0
  timeout 30 sudo -u "$APPUSER" env DISPLAY="$(grep -o ' :[0-9]*' <<< "$server" | head -n 1 | tr -d ' ')" XAUTHORITY="$(grep -o -- '-auth [^ ]*' <<< "$server" | awk '{ print $2 }')" xwininfo -root -tree | grep '"' | head -n 30
}
# The host's own log. The window's shell keeps it in the app's log folder, not in the journal.
host_log() { sudo tail -n "${1:-60}" "$DATA/logs/host.log" 2> /dev/null | cut -c1-260 || true; }
now() { date '+%Y-%m-%d %H:%M:%S'; }
# lost_calls <since> — a window whose host, or a part of it, starts again loses what it was asking.
lost_calls() {
  local lost
  sleep 15
  lost=$(sudo journalctl --no-pager -o cat -u botkins.service --since "$1" 2> /dev/null | grep -c "restarted while this was under way" || true)
  say "Window calls lost to a restart of the host: $lost"
  [ "$lost" = 0 ] || { finding "At the first start of $NEW on $OLD's data, $lost of the app window's calls failed with \"Botkins restarted while this was under way\". The host's log below says why."; host_log 80; }
}
# Printed after a failure: nothing in it may end the script before the failure is said.
logs() {
  say "── journal: the app"
  sudo journalctl --no-pager -o cat -u botkins.service 2>&1 | grep -v -E "^    at |copilot-sdk|^\[.*ERROR:gpu" | tail -n 40 || true
  say "── the host's log"
  host_log 40
  say "── journal: the update job"
  sudo journalctl --no-pager -o cat -u botkins-update.service 2>&1 | tail -n 20 || true
  say "── its processes"
  ps -u "$APPUSER" -o pid=,stat=,wchan:24=,args= 2> /dev/null | cut -c1-180 || true
  say "── windows on its display"
  windows || true
  say "── on disk"
  sudo ls -la /opt/botkins "$APPHOME" "$DATA" "$DATA/run" "$DATA/run/bin" 2> /dev/null || true
}

app_packages() {
  step "What a desktop has that a server does not"
  sudo apt-get update -q > /dev/null
  sudo apt-get install -y -q --no-install-recommends xvfb xauth dbus-x11 gnome-keyring libsecret-1-0 libgtk-3-0t64 libnss3 libasound2t64 libgbm1 libxss1 libxtst6 libnotify4 libxkbcommon0 xdg-utils x11-utils "$@" > /dev/null
  # The updater's job runs /usr/bin/node, and needs 20 or later (linux-service/README.md).
  if [ ! -x /usr/bin/node ] || [ "$(/usr/bin/node -p 'Number(process.versions.node.split(".")[0])')" -lt 20 ]; then
    sudo cp "$(command -v node)" /usr/bin/node
  fi
  say "/usr/bin/node is $(/usr/bin/node --version)."
  id "$APPUSER" > /dev/null 2>&1 || sudo useradd -m -s /bin/bash "$APPUSER"
}

# app_service <program> — botkins.service runs it under Xvfb, with a session bus and a keyring of its own.
app_service() {
  sudo tee /usr/local/bin/botkins-app-start > /dev/null << START
#!/bin/sh
# A new account's keyring is the one it opens at sign-in: without this name for it, saving a key asks on screen.
mkdir -p "\$HOME/.local/share/keyrings" && [ -e "\$HOME/.local/share/keyrings/default" ] || printf login > "\$HOME/.local/share/keyrings/default"
exec dbus-run-session -- sh -c 'printf move-test | gnome-keyring-daemon --unlock --components=secrets > /dev/null 2>&1; exec xvfb-run -a $1 --password-store=gnome-libsecret --remote-debugging-port=$PORT "--remote-allow-origins=*"'
START
  sudo chmod 755 /usr/local/bin/botkins-app-start
  sudo tee /etc/systemd/system/botkins.service > /dev/null << UNIT
[Unit]
Description=Botkins desktop app
After=network-online.target

[Service]
User=$APPUSER
Environment=HOME=$APPHOME
RuntimeDirectory=$APPUSER
RuntimeDirectoryMode=0700
RuntimeDirectoryPreserve=yes
Environment=XDG_RUNTIME_DIR=/run/$APPUSER
ExecStart=/usr/local/bin/botkins-app-start
KillMode=control-group
TimeoutStopSec=30
UNIT
  sudo systemctl daemon-reload
}

# The app has started and answers both ways.
app_up() {
  within 180 version_is "$1" || { logs; bk status --json 2>&1 | head -c 2000 || true; fail "The app does not run Botkins $1 (it says \"$(version_of || true)\")."; }
  win "window.botkins.snapshot().then(() => true)" > /dev/null || { logs; fail "The app's window does not answer."; }
  say "Running: Botkins $1, in the app."
}
app_start() {
  sudo systemctl reset-failed botkins.service 2> /dev/null || true
  sudo systemctl restart botkins.service
  app_up "$1"
}
app_stop() {
  sudo systemctl stop botkins.service
  within 30 bash -c '! pgrep -u '"$APPUSER"' -f botkins > /dev/null' || sudo pkill -KILL -u "$APPUSER" -f botkins || true
}

# The first run, as a person goes through it: AI providers are allowed, and phones may connect.
first_run() {
  win "window.botkins.setPreferences({ aiSharing: 'allow', onboarded: true }).then(() => true)" > /dev/null
  win "window.botkins.setPhoneRelay(false).then(() => true, (error) => error.message)"
  win "window.botkins.setPhoneLink(true).then(() => true)" > /dev/null
}

update_status() { win "window.botkins.appUpdateStatus()"; }
update_check() { win "window.botkins.checkAppUpdate()"; }
preview_switch() { win "window.botkins.setAppUpdatePreview($1).then(() => true)" > /dev/null; }
auto_switch() { win "window.botkins.setAppUpdateAuto($1).then(() => true)" > /dev/null; }
# What the check finds, printed and left in $answer.
look() {
  answer=$(update_check) || { logs; fail "The app's check for updates failed."; }
  say "Check: $(json '.status' <<< "$answer"), latest $(json '.latest' <<< "$answer"), can install: $(json '.canInstall' <<< "$answer") $(json '.message' <<< "$answer")"
}

# Settings → About, "Go back to an earlier version": its button pressed as a person does, with a yes to its question.
# Prints the button's words and the question's.
press_back() {
  win "(async () => {
    const button = () => {
      const label = [...document.querySelectorAll('.set-row label')].find((one) => one.textContent === 'Go back to an earlier version');
      const found = label && document.getElementById(label.htmlFor);
      return found && !found.disabled ? found : null;
    };
    for (let tries = 0; tries < 150 && !button(); tries++) {
      // After an update from 0.18.2 the app first offers a profile, over everything else, Settings too.
      const no = [...document.querySelectorAll('button')].find((one) => one.textContent.trim() === 'Continue without a profile');
      if (no && !no.disabled) no.click();
      if (tries % 5 === 0) window.dispatchEvent(new CustomEvent('botkins-open-settings', { detail: 'about' }));
      await new Promise((done) => setTimeout(done, 200));
    }
    if (!button()) return { pressed: '', page: document.body.innerText.slice(-1500) };
    const pressed = button().textContent;
    let asked = '';
    window.confirm = (question) => { asked = question; return true; };
    button().click();
    return { pressed, asked };
  })()"
}

# Printed whole when it finds something: what a desktop on a test machine lacks is no fault of the move.
app_doctor() {
  bk doctor > "$MOVE/doctor.txt" 2>&1 || true
  if grep -q "^Nothing needs fixing" "$MOVE/doctor.txt"; then say "Doctor: nothing needs fixing."; else cat "$MOVE/doctor.txt"; fi
}
data_listing() {
  say "The data folder:"
  sudo ls -l "$DATA" "$DATA/data"
}
