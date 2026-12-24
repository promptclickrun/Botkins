set -uo pipefail
cd ..
export BOTKINS_TELEMETRY=0 DO_NOT_TRACK=1 SIGNED=1 T=desktop/test/move-from-0.18.2
case $(uname -m) in x86_64) arch=x64 suffix= ;; *) arch=arm64 suffix=-arm64 ;; esac
built=$RUNNER_TEMP/branch
mkdir -p "$built" "$RUNNER_TEMP/unpacked/new" "$RUNNER_TEMP/unpacked/released"

echo "===== packages of this checkout, called 0.18.4"
cp desktop/package.json "$RUNNER_TEMP/package.json.kept"
node -e 'const fs=require("fs"),f="desktop/package.json",p=JSON.parse(fs.readFileSync(f));p.version="0.18.4";fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n")'
(cd rust && BOTKINS_VERSION=0.18.4 cargo build --release --locked -p bk-host -p bk-compute -p bk-cli --bins) || exit 1
(cd desktop && npm run build > "$RUNNER_TEMP/page.log" 2>&1 && BOTKINS_HOST_BIN="$PWD/../rust/target/release/botkins-host" BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD=1 node scripts/package-linux.mjs --only "$arch" --unsigned > "$RUNNER_TEMP/package.log" 2>&1) || { tail -n 40 "$RUNNER_TEMP/page.log" "$RUNNER_TEMP/package.log"; exit 1; }
cp desktop/release/0.18.4/linux/botkins-desktop-0.18.4"$suffix".tar.gz desktop/release/0.18.4/linux/Botkins-0.18.4*.AppImage "$built/" || exit 1
cp "$RUNNER_TEMP/package.json.kept" desktop/package.json

# holds <folder> <AppImage> — what its app/desktop/linux-service has.
holds() { (cd "$1" && chmod +x "$2" && "$2" --appimage-extract > /dev/null && ls squashfs-root/resources/app/desktop/linux-service 2>&1 | tr '\n' ' '; echo); }
echo "===== what the built packages hold"
tar -tzf "$built/botkins-desktop-0.18.4$suffix.tar.gz" | grep "/linux-service/" || { echo "::error::the built tar.gz has no linux-service"; exit 1; }
echo "AppImage: $(holds "$RUNNER_TEMP/unpacked/new" "$(echo "$built"/Botkins-0.18.4*.AppImage)")"
echo "===== and the released 0.18.3 AppImage"
curl -fsSL --retry 3 -o "$RUNNER_TEMP/released.AppImage" "https://github.com/promptclickrun/Botkins/releases/download/v0.18.3/Botkins-0.18.3$suffix.AppImage"
echo "AppImage: $(holds "$RUNNER_TEMP/unpacked/released" "$RUNNER_TEMP/released.AppImage")"

run() { echo "===== $*"; bash $T/"$@"; local code=$?; echo "===== $* ended $code"; return $code; }
clean_machine() {
  sudo sed -i '/# botkins-move$/d' /etc/hosts
  sudo systemctl stop botkins.service
  sudo pkill -KILL -u bkapp; sleep 3; sudo userdel -r bkapp 2>/dev/null
  sudo rm -rf /opt/botkins /etc/botkins /usr/local/libexec/botkins-update-helper.mjs /etc/systemd/system/botkins*
  sudo systemctl daemon-reload
  sudo pkill -f fake-github.mjs; pkill -f terminal-e2e/model.mjs; sleep 3
}
bad=0
package=$built/botkins-desktop-0.18.4$suffix.tar.gz

echo "########## B: 0.18.2, then 0.18.3 as released, then this build by the old helper, the line, back to 0.18.3"
export MOVE_DIR="$RUNNER_TEMP/move-b"
run setup.sh desktop && run desktop.sh install && run desktop.sh update && run desktop.sh released-line \
  && NEW_VERSION=0.18.4 run desktop.sh by-update "$package" \
  && NEW_VERSION=0.18.4 run desktop.sh go-back-line 0.18.3 0.18.3 || { bad=1; bash $T/desktop.sh logs; }

clean_machine
echo "########## A: 0.18.2, this build over it by hand, the line, back to 0.18.2"
export MOVE_DIR="$RUNNER_TEMP/move-a"
run setup.sh desktop && run desktop.sh install \
  && NEW_VERSION=0.18.4 run desktop.sh by-hand "$package" \
  && NEW_VERSION=0.18.4 run desktop.sh go-back-line 0.18.2 0.18.4 || { bad=1; bash $T/desktop.sh logs; }

echo "########## C and D: on the machine of A, going back that the updater undoes"
NEW_VERSION=0.18.4 run desktop.sh by-hand "$package" || bad=1
NEW_VERSION=0.18.4 run desktop.sh go-back-undone on || { bad=1; bash $T/desktop.sh logs; }
NEW_VERSION=0.18.4 run desktop.sh go-back-undone off || { bad=1; bash $T/desktop.sh logs; }
exit $bad
