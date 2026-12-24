set -euo pipefail
cd ..
export OLD_VERSION=0.18.3 NEW_VERSION=0.18.4 SIGNED=1 BOTKINS_TELEMETRY=0 DO_NOT_TRACK=1
command -v gpg gpgv > /dev/null || brew install gnupg
bash desktop/test/signed-packages/mac.sh terminal-real
