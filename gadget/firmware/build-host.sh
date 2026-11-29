#!/bin/sh
# Builds the gadget for this computer (firmware/host): build/botkins-gadget-sim, and
# build/botkins-gadget-screens, which draws every screen to PNG files.
# CXX and CC name the compilers ("c++" and "cc" without them; `zig c++` and `zig cc` work too).
set -e
cd "$(dirname "$0")"
mkdir -p build
${CC:-cc} -c -O2 -std=c99 core/third_party/monocypher/monocypher.c -o build/monocypher.o
${CXX:-c++} -std=c++17 -O2 -Wall -Wextra -pthread -Icore/include -Icore/third_party/monocypher \
  core/src/crypto.cpp core/src/json.cpp core/src/link.cpp core/src/relay.cpp core/src/gadget.cpp core/src/live.cpp core/src/sockets.cpp \
  host/main.cpp host/websocket.cpp build/monocypher.o \
  -o build/botkins-gadget-sim
echo build/botkins-gadget-sim

# The screen. The fonts reach it as a board's build embeds files: byte arrays in a generated source.
${CC:-cc} -O2 -std=c99 -Wall -Wextra host/embed.c -o build/embed
build/embed build/fonts.cpp botkins_serif core/fonts/DejaVuSerif-Bold.ttf botkins_sans core/fonts/OpenSans-Regular.ttf
${CXX:-c++} -std=c++17 -O2 -Wall -Wextra -Icore/include \
  core/src/draw.cpp core/src/faces.cpp core/src/home.cpp core/src/nav.cpp core/src/nav_draw.cpp core/src/json.cpp host/screens.cpp build/fonts.cpp \
  -o build/botkins-gadget-screens
echo build/botkins-gadget-screens

# The StopWatch's Wi-Fi editor and the core's trial against scripted Wi-Fi.
${CXX:-c++} -std=c++17 -O2 -Wall -Wextra -pthread -Icore/include -Icore/third_party/monocypher -Iesp32/boards/m5stack-stopwatch \
  core/src/json.cpp core/src/crypto.cpp core/src/link.cpp core/src/relay.cpp core/src/gadget.cpp core/src/live.cpp core/src/sockets.cpp core/src/draw.cpp \
  core/src/faces.cpp core/src/home.cpp core/src/nav.cpp core/src/nav_draw.cpp \
  esp32/boards/m5stack-stopwatch/wifi_menu.cpp host/wifi_test.cpp build/monocypher.o \
  -o build/botkins-gadget-wifi
echo build/botkins-gadget-wifi

# The menus' gestures and actions (core/src/nav.cpp) against a clock of the test's own.
${CXX:-c++} -std=c++17 -O2 -Wall -Wextra -Icore/include \
  core/src/nav.cpp core/src/json.cpp host/nav_test.cpp \
  -o build/botkins-gadget-nav
echo build/botkins-gadget-nav

# The StopWatch's battery gauge (its board header has no ESP-IDF in it), checked on this computer.
${CXX:-c++} -std=c++17 -O2 -Wall -Wextra -Icore/include -Iesp32/boards/m5stack-stopwatch \
  host/battery_test.cpp \
  -o build/botkins-gadget-battery
echo build/botkins-gadget-battery
