#!/usr/bin/env bash
# Build from the pinned files in a separate ignored tree. Never patch a
# developer's checkout, a downloaded model or someone's saved voice.
set -euo pipefail
root=$(cd "$1" && pwd)
case "$2" in ios|android|desktop) ;; *) exit 2 ;; esac
pin=dfd1c3c88297c190f69ca6b7f7b3431373a211fa
test "$(git -C "$root" rev-parse HEAD)" = "$pin"
out="$root/runtime/build-botkins-$2"
mkdir -p "$out"
git -C "$root" archive "$pin" runtime neutts/voices | tar -xf - -C "$out"
here=$(cd "$(dirname "$0")" && pwd)
git -C "$root" apply --directory="runtime/build-botkins-$2" "$here/reference-end.patch"
cat > "$out/runtime/licenses/Botkins-NeuTTS.txt" <<'NOTICE'
Botkins modified Neuphonic NeuTTS 2.1.0 (dfd1c3c) in src/engine/neutts_mini.cpp
to correct reference timing at voice open. The original license and notices
apply. Model weights and preset voices are unchanged.
NOTICE
printf '%s\n' "$out"
