# A Linux computer with a desktop's libraries and a normal user, to start the packaged desktop app on
# (desktop/test/linux-app/run.mjs, rust/tests/shell/app.test.mjs). The app and the test files are
# copied into the running container; it needs no network after this build.
#
#   docker build -t botkins-linux-app desktop/test/linux-app
#   docker run --rm -it --network none --security-opt seccomp=unconfined --security-opt apparmor=unconfined botkins-linux-app
FROM node:24-bookworm-slim

# The pinned engine a chat runs on (rust/crates/bk-next/src/install.rs), which the app would
# otherwise download on its first reply.
ARG TARGETARCH
ADD https://github.com/anomalyco/opencode/releases/download/v2.3.2/opencode-linux-arm64.tar.gz /tmp/engine-arm64.tar.gz
ADD https://github.com/anomalyco/opencode/releases/download/v2.3.2/opencode-linux-x64.tar.gz /tmp/engine-amd64.tar.gz

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates xvfb xauth x11-utils xdotool procps dbus dbus-x11 gnome-keyring libsecret-tools xdg-utils \
    fonts-dejavu fonts-liberation libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdbus-1-3 libdrm2 \
    libexpat1 libgbm1 libgtk-3-0 libnotify4 libnspr4 libnss3 libpango-1.0-0 libsecret-1-0 libx11-xcb1 \
    libxcb-dri3-0 libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libxshmfence1 libxss1 libxtst6 \
    libxkbcommon0 libxkbcommon-x11-0 \
  && rm -rf /var/lib/apt/lists/* \
  && case "$TARGETARCH" in \
       arm64) sha=9d10185acdb72336e086e699ca363a6065f410fd3c1caed0dc8046e95ac06ccb ;; \
       amd64) sha=563b5d663637226b6e3bb4bb6803281bc39b0d2cd88db06d674b6420aab009b0 ;; \
     esac \
  && echo "$sha  /tmp/engine-$TARGETARCH.tar.gz" | sha256sum -c - \
  && mkdir -p /opt/engine && tar -xzf /tmp/engine-$TARGETARCH.tar.gz -C /opt/engine \
  && rm /tmp/engine-*.tar.gz \
  && useradd --create-home --shell /bin/bash tester \
  && install -d -o tester -g tester /work

ENV BOTKINS_TEST_ENGINE=/opt/engine/opencode BOTKINS_TEST_PATH=/opt/engine
USER tester
WORKDIR /work
CMD ["bash"]
