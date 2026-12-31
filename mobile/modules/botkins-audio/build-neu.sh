#!/bin/bash
set -eu
src=$(cd "$1" && pwd)
cd "$(dirname "$0")"
test "$(git -C "$src" rev-parse HEAD)" = dfd1c3c88297c190f69ca6b7f7b3431373a211fa
export NEUTTS_TELEMETRY_DEFAULT=-1 NEUTTS_TELEMETRY_URL=""
if [[ ${2:-ios} == android ]]; then
  out="$src/runtime/dist/android"
  "$src/runtime/scripts/build_android.sh" --abi arm64-v8a,x86_64 --out "$out"
  ndk=${ANDROID_NDK:-$ANDROID_NDK_HOME}
  for abi in arm64-v8a x86_64; do
    arch=$abi
    if [[ $abi == arm64-v8a ]]; then arch=aarch64; fi
    dst="android/src/main/jniLibs/$abi"
    mkdir -p "$dst"
    cp "$out/libs/$abi/libneutts.so" "$dst/"
    "$ndk"/toolchains/llvm/prebuilt/*/bin/"$arch-linux-android24-clang++" -std=c++20 -shared -static-libstdc++ -fPIC -Wl,-z,max-page-size=16384 -I"$out/include" android/neu.cpp -L"$dst" -lneutts -o "$dst/libbotkins_neu.so"
  done
  folder=android/src/main/assets/neu
  mkdir -p "$folder"
  cp -R "$out"/{neutts-data,LICENSE,licenses,THIRD_PARTY_NOTICES.md} "$src/neutts/voices" "$folder/"
  exit 0
fi
"$src/runtime/scripts/build_apple.sh" --slices "ios ios-sim" --out "$src/runtime/dist/apple"
cp -R "$src/runtime/dist/apple/NeuTTS.xcframework" ios/
mkdir -p ios/NeuPresets
cp "$src"/neutts/voices/* ios/NeuPresets/
