#!/usr/bin/env bash
# Makes a clean test machine ready for one scenario of .github/workflows/move-from-0.18.2.yml:
#
#   - the published files of the old version, checked against the real release key's signature;
#   - the new version, as the build job made it, signed with a key made for this run;
#   - a stand-in GitHub that has both (fake-github.mjs), with its certificate in the machine's store;
#   - a stand-in model for the bots.
#
#   setup.sh <terminal|desktop|appimage> <folder of the new version's packages>
#
# /etc/hosts is not changed here: a test switches the stand-in on only while it updates (lib.sh,
# hijack_on), because the engine of the bots' harness comes from the real GitHub.
. "$(dirname "$0")/lib.sh"
kind=$1
[ "$SIGNED" = 1 ] || built=$(cd "$2" && pwd)

mkdir -p "$MOVE/releases/v$OLD" "$MOVE/releases/v$NEW" "$MOVE/snap"
# GitHub's machines leave /opt open to everybody. A person's computer has it root's own, and Botkins
# installs for the whole computer only where every folder above is.
say "/opt on this machine: $(ls -ld /opt | awk '{ print $1, $3 }')"
sudo setfacl -b /opt 2> /dev/null || true
sudo chown root:root /opt
sudo chmod 755 /opt
say "/opt for the test: $(ls -ld /opt | awk '{ print $1, $3 }')"

# GitHub's machines give every account the runner's own XDG folders (/etc/environment), so another
# person's service would look for its files under the runner's home. A person's computer doesn't.
say "XDG settings every account gets on this machine: $(grep '^XDG_' /etc/environment 2> /dev/null | tr '\n' ' ')"
sudo sed -i '/^XDG_/d' /etc/environment

step "The published files of Botkins $OLD"
files="SHA256SUMS SHA256SUMS.asc botkins-release.asc install.sh"
case $kind in
  terminal) files="$files botkins-terminal-$OLD-linux-$ARCH.tar.gz" ;;
  desktop) files="$files botkins-desktop-$OLD$SUFFIX.tar.gz" ;;
  appimage) files="$files Botkins-$OLD$SUFFIX.AppImage" ;;
  *) fail "Unknown kind of test: $kind" ;;
esac
for file in $files; do
  curl -fsSL --retry 3 -o "$MOVE/releases/v$OLD/$file" "https://github.com/promptclickrun/Botkins/releases/download/v$OLD/$file"
done
(
  cd "$MOVE/releases/v$OLD"
  mkdir -m 700 "$MOVE/gnupg-real"
  gpg --batch --quiet --homedir "$MOVE/gnupg-real" --yes --dearmor --output "$MOVE/gnupg-real/release.gpg" botkins-release.asc
  gpgv --homedir "$MOVE/gnupg-real" --status-fd 1 --keyring "$MOVE/gnupg-real/release.gpg" SHA256SUMS.asc SHA256SUMS > "$MOVE/gpgv.status" 2>/dev/null || fail "The downloaded $OLD does not have a good signature."
  grep -q "^\[GNUPG:\] VALIDSIG $REAL_KEY " "$MOVE/gpgv.status" || fail "The downloaded $OLD is not signed by the Botkins release key."
  for file in $files; do
    case $file in *.tar.gz | *.AppImage) grep -q "^$(sha256sum "$file" | cut -d' ' -f1)  $file\$" SHA256SUMS || fail "$file is not the published file." ;; esac
  done
)
say "Signed by the Botkins release key, and each package is the one in SHA256SUMS."

if [ "$SIGNED" = 1 ]; then
  step "The published files of Botkins $NEW, as the release has them"
  packages="botkins-terminal-$NEW-linux-$ARCH.tar.gz botkins-desktop-$NEW$SUFFIX.tar.gz"
  [ "$kind" != appimage ] || packages="$packages Botkins-$NEW$SUFFIX.AppImage"
  for file in SHA256SUMS SHA256SUMS.asc botkins-release.asc install.sh $packages; do
    curl -fsSL --retry 3 -o "$MOVE/releases/v$NEW/$file" "https://github.com/promptclickrun/Botkins/releases/download/v$NEW/$file"
  done
  (
    cd "$MOVE/releases/v$NEW"
    gpgv --homedir "$MOVE/gnupg-real" --status-fd 1 --keyring "$MOVE/gnupg-real/release.gpg" SHA256SUMS.asc SHA256SUMS > "$MOVE/gpgv.status" 2>/dev/null || fail "The downloaded $NEW does not have a good signature."
    grep -q "^\[GNUPG:\] VALIDSIG $REAL_KEY " "$MOVE/gpgv.status" || fail "The downloaded $NEW is not signed by the Botkins release key."
    for file in $packages; do grep -q "^$(sha256sum "$file" | cut -d' ' -f1)  $file\$" SHA256SUMS || fail "$file is not the published file."; done
  )
  say "Signed by the Botkins release key too. Nothing in either version is changed."
  printf '%s\n' "$REAL_KEY" > "$MOVE/fingerprint"
  cp "$MOVE/releases/v$OLD/botkins-release.asc" "$MOVE/key.asc"
else
step "Botkins $NEW, signed with a key made for this run"
mkdir -m 700 "$MOVE/gnupg"
export GNUPGHOME=$MOVE/gnupg
gpg --batch --quiet --pinentry-mode loopback --passphrase '' --quick-generate-key "Botkins move test key <move@example.invalid>" ed25519 sign 2d 2>/dev/null
gpg --batch --with-colons --list-keys | awk -F: '$1 == "fpr" { print $10; exit }' > "$MOVE/fingerprint"
gpg --batch --yes --armor --output "$MOVE/key.asc" --export "$(cat "$MOVE/fingerprint")"
for file in "$built"/botkins-terminal-"$NEW"-linux-"$ARCH".tar.gz "$built"/botkins-desktop-"$NEW$SUFFIX".tar.gz "$built"/Botkins-"$NEW$SUFFIX".AppImage; do
  [ -f "$file" ] || fail "The build has no $(basename "$file")."
  ln "$file" "$MOVE/releases/v$NEW/" 2>/dev/null || cp "$file" "$MOVE/releases/v$NEW/"
done
cp "$desktop/install/install.sh" "$MOVE/releases/v$NEW/install.sh"
cp "$MOVE/key.asc" "$MOVE/releases/v$NEW/botkins-release.asc"
(cd "$MOVE/releases/v$NEW" && sha256sum botkins-terminal-* botkins-desktop-* Botkins-* > SHA256SUMS && cat SHA256SUMS)
gpg --batch --yes --pinentry-mode loopback --passphrase '' --armor --detach-sign --output "$MOVE/releases/v$NEW/SHA256SUMS.asc" "$MOVE/releases/v$NEW/SHA256SUMS"
gpgconf --kill gpg-agent || true
unset GNUPGHOME
say "The test's key: $(cat "$MOVE/fingerprint")"
fi
publish "$OLD"

step "The stand-in GitHub's certificate, in the machine's store"
mkdir -p "$MOVE/tls"
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$MOVE/tls/ca.key" -out "$MOVE/tls/ca.pem" -days 2 -subj "/CN=Botkins move test authority" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout "$MOVE/tls/server.key" -out "$MOVE/tls/server.csr" -subj "/CN=github.com" 2>/dev/null
printf 'subjectAltName=DNS:github.com,DNS:api.github.com\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n' > "$MOVE/tls/ext"
openssl x509 -req -in "$MOVE/tls/server.csr" -CA "$MOVE/tls/ca.pem" -CAkey "$MOVE/tls/ca.key" -CAcreateserial -out "$MOVE/tls/server.pem" -days 2 -extfile "$MOVE/tls/ext" 2>/dev/null
sudo cp "$MOVE/tls/ca.pem" "$CA"
sudo chmod 644 "$CA"
sudo update-ca-certificates > /dev/null
# curl and GnuPG read the machine's store. Node does not: the 0.18.2 programs are Node, so every
# service is started with the one setting Node has for that. No installed file is changed by it.
for scope in system user; do
  sudo mkdir -p "/etc/systemd/$scope.conf.d"
  printf '[Manager]\nDefaultEnvironment=NODE_EXTRA_CA_CERTS=%s DO_NOT_TRACK=1 BOTKINS_TELEMETRY=0\n' "$CA" | sudo tee "/etc/systemd/$scope.conf.d/botkins-move-test.conf" > /dev/null
done
sudo systemctl daemon-reexec
say "Services get NODE_EXTRA_CA_CERTS=$CA (Node reads no other store)."

step "The stand-in GitHub and the stand-in model"
say "On port 443 of this machine before the test: $(sudo ss -Hltnp 'sport = :443' 2>/dev/null | awk '{ print $4, $6 }' | tr '\n' ' ')"
sudo iptables -t nat -A OUTPUT -p tcp -d "$FAKE_ADDRESS" --dport 443 -j REDIRECT --to-ports "$FAKE_PORT"
sudo nohup "$(command -v node)" "$here/fake-github.mjs" "$MOVE/releases" "$MOVE/tls/server.pem" "$MOVE/tls/server.key" "$MOVE/github.log" "$FAKE_PORT" > "$MOVE/github.out" 2>&1 < /dev/null &
nohup node "$desktop/test/terminal-e2e/model.mjs" "$MODEL_PORT" > "$MOVE/model.log" 2>&1 < /dev/null &
within 30 bash -c "exec 3<>/dev/tcp/127.0.0.1/$MODEL_PORT" 2>/dev/null || { cat "$MOVE/model.log"; fail "The stand-in model did not start."; }
hijack_on
within 30 curl -fsS -o /dev/null https://github.com/promptclickrun/Botkins/releases.atom || { sudo cat "$MOVE/github.out"; fail "The stand-in GitHub does not answer."; }
say "curl finds: $(curl -sI -o /dev/null -w '%{redirect_url}' https://github.com/promptclickrun/Botkins/releases/latest)"
hijack_off
