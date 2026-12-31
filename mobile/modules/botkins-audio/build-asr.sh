#!/bin/bash
# Run before pod install or the Android native build. No weights in these libraries.
set -eu
cd "$(dirname "$0")"
module=$PWD
cd ../../../rust
case "${1:-}" in
  ios)
    for target in aarch64-apple-ios aarch64-apple-ios-sim x86_64-apple-ios; do
      cargo build --locked --release -p bk-tinyasr --target "$target"
    done
    mkdir -p target/simulator
    lipo -create target/{aarch64-apple-ios-sim,x86_64-apple-ios}/release/libbk_tinyasr.a -output target/simulator/libbk_tinyasr.a
    notices="$module/ios/ASRNotices"
    xcodebuild -create-xcframework -library target/aarch64-apple-ios/release/libbk_tinyasr.a -library target/simulator/libbk_tinyasr.a -output "$module/ios/TinyAsr.xcframework"
    ;;
  android)
    notices="$module/android/src/main/assets/ASRNotices"
    cargo ndk -t arm64-v8a -t x86_64 -o "$module/android/src/main/jniLibs" build --locked --release -p bk-tinyasr
    ;;
  *) echo "Choose ios or android" >&2; exit 1 ;;
esac
mkdir -p "$notices"
cp crates/bk-tinyasr/{LICENSE-TinyASR,LICENSE-Silero} "$notices/"
