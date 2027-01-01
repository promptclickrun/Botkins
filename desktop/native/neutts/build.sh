#!/bin/bash
# Optional developer build. No gated weights or credentials.
set -eu
cd "$(dirname "$0")"
upstream=$(./prepare-runtime.sh "$1" desktop)
cmake -S "$upstream/runtime" -B build/engine -DNEUTTS_SHARED=ON -DGGML_NATIVE=OFF -DNEUTTS_TELEMETRY_DEFAULT=-1 -DNEUTTS_TELEMETRY_URL= -DNEUTTS_CLI=OFF -DCMAKE_BUILD_TYPE=Release
cmake --build build/engine --target neutts -j2
cp -R build/engine/libneutts.* build/engine/neutts-data build/
rpath='$ORIGIN'
if [[ $(uname) == Darwin ]]; then rpath=@loader_path; fi
c++ -std=c++20 -I"$upstream/runtime/include" voice.cpp -Lbuild -lneutts "-Wl,-rpath,$rpath" -o build/botkins-neutts
cp -R "$upstream/neutts/voices" "$upstream/runtime/licenses" "$upstream/runtime/THIRD_PARTY_NOTICES.md" "$upstream/runtime/LICENSE" build/
