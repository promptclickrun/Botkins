#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
device=$1
out=$(mktemp -d)
python3 scripts/voice-fixtures/generate.py "$out"
afconvert -f m4af -d aac "$out/stereo48000.wav" "$out/stereo.m4a"
xcrun --sdk iphonesimulator swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios16.4-simulator -O \
  modules/botkins-audio/ios/VoiceSample.swift modules/botkins-audio/ios/NeuPlaybackQueue.swift scripts/voice-fixtures/main.swift -o "$out/decode"
xcrun simctl privacy "$device" revoke microphone app.botkins.mobile
xcrun simctl spawn "$device" "$out/decode" "$out"/*.wav "$out/stereo.m4a"
BOTKINS_SAMPLE_PLATFORM=ios BOTKINS_SAMPLE_DIR="$out" node --import tsx --test tests/voice-local-setup.test.ts
