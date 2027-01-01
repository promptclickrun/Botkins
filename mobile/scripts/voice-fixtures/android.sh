#!/usr/bin/env bash
# Disposable GitHub runner only. Run the production class from the installed
# debug app, with Android's recording permission denied.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true ]] || exit 1
if ! command -v ffmpeg || ! command -v setfacl; then
  sudo apt-get update -qq
  sudo apt-get install -y --no-install-recommends ffmpeg acl
fi
cd "$(dirname "$0")/../.."
out=$(mktemp -d)
assets=android/app/src/androidTest/assets
python3 scripts/voice-fixtures/generate.py "$assets"
ffmpeg -loglevel error -i "$assets/stereo48000.wav" -c:a aac "$assets/stereo.m4a"
mkdir -p android/app/src/androidTest/java/app/botkins/test
cp scripts/voice-fixtures/DecodeTest.java android/app/src/androidTest/java/app/botkins/test/
echo >>android/app/build.gradle
echo 'android.defaultConfig.testInstrumentationRunner = "app.botkins.test.DecodeTest"' >>android/app/build.gradle
(cd android && ./gradlew :app:assembleDebugAndroidTest --no-daemon --max-workers=2 -PreactNativeArchitectures=x86_64)
export PATH="$ANDROID_HOME/emulator:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
image="system-images;android-35;google_apis;x86_64"
sdkmanager --install "emulator" "$image"
echo no | avdmanager create avd -n voice -k "$image" --force
if [[ ! -w /dev/kvm ]]; then
  sudo setfacl -m "u:$(id -un):rw" /dev/kvm
fi
emulator -avd voice -no-window -no-snapshot -no-audio -gpu swiftshader -no-boot-anim -camera-back none -camera-front none >"$out/emulator.log" 2>&1 &
pid=$!
trap 'kill "$pid" || true' EXIT
timeout 300 bash -c 'adb wait-for-device; until adb shell getprop sys.boot_completed | grep -q 1; do sleep 2; done' || { tail -50 "$out/emulator.log"; exit 1; }
adb install -t android/app/build/outputs/apk/debug/app-debug.apk
adb install -t android/app/build/outputs/apk/androidTest/debug/app-debug-androidTest.apk
adb shell am instrument -w app.botkins.mobile.test/app.botkins.test.DecodeTest | tee "$out/report"
grep -q 'files=decode-passed' "$out/report"
for name in stereo44100.wav stereo48000.wav stereo.m4a; do
  adb exec-out run-as app.botkins.mobile cat "files/$name.pcm" >"$out/$name.pcm"
done
BOTKINS_SAMPLE_PLATFORM=android BOTKINS_SAMPLE_DIR="$out" node --import tsx --test tests/voice-local-setup.test.ts
