# Botkins on a server.
#
# The image (the last stage, `terminal`) is the terminal host: the workspace and the phone
# link as the programs of the Rust host (rust/), with a private Linux desktop. It is what
# `docker compose up` runs. See docs/terminal.md.
#
# It holds what a release's terminal tarball holds. By default that is built from this checkout,
# which takes the sources of rust/ as a second build context:
#
#   docker build --build-context botkins-rust=../rust --target terminal .
#
# (desktop/docker-compose.yml names it, so `docker compose up --build` needs nothing more.) A
# release gives its own signed build instead, unpacked into a folder `amd64` and `arm64` each:
#
#   docker build --build-context botkins-release=<folder> --target terminal .

# The folder rust/ lies outside this one. `--build-context botkins-rust=../rust` puts it in the place
# of this stage (docker-compose.yml does). Without a stage of this name, a build that takes a
# release's programs would still ask for the folder, and fail.
FROM scratch AS botkins-rust

# The terminal host's programs, built from the sources. The host takes its version and a few tables
# from desktop/.
FROM rust:1-bookworm AS botkins-programs
ARG TARGETARCH
WORKDIR /build
# The Rust it is built with is the one of the sources, whichever the image brings.
COPY --from=botkins-rust rust-toolchain.toml ./rust/
RUN cd rust && rustup toolchain install && rustc --version
COPY --from=botkins-rust Cargo.toml Cargo.lock ./rust/
COPY --from=botkins-rust crates ./rust/crates
COPY package.json ./desktop/
COPY desktop ./desktop/desktop
# How much the compiler optimizes is what rust/Cargo.toml says, unless these are given. The check of a pull request does
# (.github/workflows/tests.yml): it asks whether the image builds and serves, and not how fast it is.
ARG CARGO_PROFILE_RELEASE_OPT_LEVEL
ARG CARGO_PROFILE_RELEASE_LTO
ARG CARGO_PROFILE_RELEASE_CODEGEN_UNITS
RUN --mount=type=cache,id=botkins-cargo,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=botkins-target-${TARGETARCH},target=/build/rust/target,sharing=locked \
    cd rust \
  && cargo build --release --locked -p bk-host -p bk-compute -p bk-cli --bins \
  && install -D -t /programs target/release/botkins-host target/release/bk-exec target/release/botkins

# What a release's tarball holds, put together by the script that makes releases
# (scripts/package-terminal.mjs): bin/, share/botkins/, docker/desktop/. The runtimes for speech
# are pinned and checked against their SHA-256; no model is in the image.
FROM node:24-bookworm-slim AS botkins-release-build
ARG TARGETARCH
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates bzip2 \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /build
COPY package.json package-lock.json ./
# For GitHub's runtime for the Copilot plan. No package's own script runs.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY . .
COPY --from=botkins-programs /programs /programs
RUN arch=$(node -p process.arch) \
  && BOTKINS_HOST_BIN=/programs/botkins-host BOTKINS_SKIP_CUA_DRIVER_DOWNLOAD=1 \
       node scripts/package-terminal.mjs --only "linux-$arch" --out /tmp/release \
  && mkdir -p "/release/${TARGETARCH}" \
  && tar -xzf /tmp/release/botkins-terminal-*.tar.gz -C "/release/${TARGETARCH}" --strip-components=1

# The release the image is made of: `--build-context botkins-release=<folder>` puts another in its place.
FROM scratch AS botkins-release
COPY --from=botkins-release-build /release/ /

# What the image takes of a release: all of it but the driver for computer use, which a release's
# tarball carries and this image has never had.
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS botkins-files
ARG TARGETARCH
COPY --from=botkins-release /${TARGETARCH}/ /botkins/
RUN rm -rf /botkins/share/botkins/cua-driver

# The terminal host with its private desktop. This is the image.
FROM node:24-bookworm-slim AS terminal

ENV DEBIAN_FRONTEND=noninteractive

# Certificates for the providers and the relay, git for bots that work in a project folder, and
# tini so the service is stopped properly and the tools it starts are reaped. Firefox can run
# on hosts where Docker's namespace restrictions prevent Chromium from starting its sandbox.
# The host itself needs no Node.js. The image keeps it for what bots run: tools started with
# `npx` or `node` (as several of the built-in tool servers are), plugins written for Node, and the
# provider command lines that npm installs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git tini bzip2 \
    xvfb xauth x11-utils xdotool ffmpeg openbox hsetroot dbus-daemon xterm pcmanfm \
    chromium firefox-esr fonts-dejavu-core fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /opt/botkins

COPY --from=botkins-files /botkins/ ./

RUN groupadd --system --gid 10001 botkins \
  && useradd --system --uid 10001 --gid 10001 --create-home --home-dir /var/lib/botkins/home --shell /usr/sbin/nologin botkins \
  && install -d -o botkins -g botkins -m 0700 /var/lib/botkins /var/lib/botkins/home \
  && ln -s /opt/botkins/bin/botkins /usr/local/bin/botkins

# BOTKINS_IMAGE names the image this is, so `botkins update` can say what to pull: a container is
# replaced by a new image, never updated from inside.
ENV NODE_ENV=production \
    BOTKINS_DATA_DIR=/var/lib/botkins \
    BOTKINS_IMAGE=ghcr.io/promptclickrun/botkins \
    HOME=/var/lib/botkins/home

USER botkins
VOLUME ["/var/lib/botkins"]
# The phone link. The control socket stays inside the container: `docker compose exec botkins botkins pair`.
EXPOSE 47610
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["botkins", "status", "--json"]
ENTRYPOINT ["/usr/bin/tini", "--", "botkins"]
CMD ["serve"]
