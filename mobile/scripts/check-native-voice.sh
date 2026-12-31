#!/usr/bin/env bash
# A disposable checkout only. Builds the public runtime. No gated model, signing, store or OTA command.
set -euo pipefail
cd "$(dirname "$0")/.."
platform=${1:?Choose ios or android}
upstream=$(cd "${2:?Expected the pinned public neuphonic/neutts source directory}" && pwd)
test "$(git -C "$upstream" rev-parse HEAD)" = dfd1c3c88297c190f69ca6b7f7b3431373a211fa
export CI=1 EXPO_NO_TELEMETRY=1 BOTKINS_OTA_CHANNEL="" BOTKINS_CARPLAY=""
case "$platform" in
  ios)
    [[ "$(uname)" = Darwin && "$(uname -m)" = arm64 ]]
    xcodebuild -version
    xcrun simctl list devices available
    (cd ../rust && rustup target add aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios)
    ;;
  android)
    export ANDROID_NDK="${ANDROID_NDK:-${ANDROID_NDK_HOME:?Use Android NDK r28 or newer}}"
    (cd ../rust && rustup target add aarch64-linux-android x86_64-linux-android)
    cargo ndk --version
    ;;
  *) echo 'Choose ios or android' >&2; exit 1 ;;
esac
npm ci --no-audit --no-fund
modules/botkins-audio/build-asr.sh "$platform"
modules/botkins-audio/build-neu.sh "$upstream" "$platform"
if [[ "$platform" == ios ]]; then
  node scripts/build-widget-assets.mjs
  node_modules/.bin/expo prebuild --platform ios --no-install
  (cd ios && pod install)
  out=${VOICE_DERIVED_DATA:-$(mktemp -d)}
  xcodebuild -workspace ios/Botkins.xcworkspace -scheme Botkins -configuration Debug \
    -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' -derivedDataPath "$out" \
    -jobs 2 ONLY_ACTIVE_ARCH=YES ARCHS=arm64 CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO build
  app="$out/Build/Products/Debug-iphonesimulator/Botkins.app"
  test -f "$app/NeuPresets/voices.json"
  test -d "$app/Frameworks/NeuTTS.framework"
  echo "Simulator build: $app"
else
  node_modules/.bin/expo prebuild --platform android --no-install
  cd android
  ./gradlew :app:assembleDebug --no-daemon --max-workers=2 -PreactNativeArchitectures=x86_64
  archive=app/build/outputs/apk/debug/app-debug.apk
  for resource in lib/x86_64/libbk_tinyasr.so lib/x86_64/libbotkins_neu.so lib/x86_64/libneutts.so assets/neu/voices/voices.json; do
    unzip -Z1 "$archive" "$resource"
  done
fi
