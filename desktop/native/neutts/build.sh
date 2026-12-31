#!/bin/bash
# Optional developer build. No gated weights or credentials.
set -eu
cd "$(dirname "$0")"
upstream=$(cd "$1" && pwd)
test "$(git -C "$upstream" rev-parse HEAD)" = dfd1c3c88297c190f69ca6b7f7b3431373a211fa
cmake -S "$upstream/runtime" -B build -DNEUTTS_SHARED=ON -DGGML_NATIVE=OFF -DNEUTTS_TELEMETRY_DEFAULT=-1 -DNEUTTS_TELEMETRY_URL= -DNEUTTS_CLI=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build --target neutts -j2
rpath='$ORIGIN'
if [[ $(uname) == Darwin ]]; then rpath=@loader_path; fi
c++ -std=c++20 -I"$upstream/runtime/include" voice.cpp -Lbuild -lneutts "-Wl,-rpath,$rpath" -o build/botkins-neutts
cp -R "$upstream/neutts/voices" "$upstream/runtime/licenses" "$upstream/runtime/THIRD_PARTY_NOTICES.md" "$upstream/runtime/LICENSE" build/
