#!/bin/bash
# Opens the real Messages sheet in a simulator through ComposeSheet.swift, one scene at a time, and
# prints what each request was answered and when the sheet really came and went. Mac only, by hand:
#
#   run.sh <udid> [scene ...]
#
# Use a simulator made for this and delete it afterwards: every process in it gets shim.m loaded.
# Nothing can be sent from a simulator. The X, a swipe down and the folds need a person or agent-device
# while a scene is open ("draft" alone waits). HOLD is how long a scene stays open, in seconds.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
module="$here/../../../../modules/botkins-messages/ios"
udid="$1"; shift
out="${OUT:-$(mktemp -d)}"
app="$out/Sheet.app"
id=app.botkins.sheetcheck
target=arm64-apple-ios17.0-simulator
mkdir -p "$app"
cp "$here/Info.plist" "$app/"
xcrun -sdk iphonesimulator clang -fobjc-arc -dynamiclib -framework Foundation -target $target "$here/shim.m" -o "$out/shim.dylib"
xcrun -sdk iphonesimulator swiftc -swift-version 5 -target $target "$here/main.swift" "$module/ComposeSheet.swift" "$module/MessageStaging.swift" -o "$app/sheet"
codesign -s - -f "$out/shim.dylib" "$app" 2>/dev/null
xcrun simctl spawn "$udid" launchctl setenv DYLD_INSERT_LIBRARIES "$out/shim.dylib"
xcrun simctl install "$udid" "$app"
for scene in "${@:-draft}"; do
  echo "== $scene"
  : > "$out/$scene.txt"
  SIMCTL_CHILD_DYLD_INSERT_LIBRARIES="$out/shim.dylib" xcrun simctl launch --terminate-running-process --stdout="$out/$scene.txt" --stderr=/dev/null "$udid" $id "$scene" >/dev/null
  sleep "${HOLD:-14}"
  cat "$out/$scene.txt"
done
