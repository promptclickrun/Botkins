set -e
case "$(uname)" in
Linux)
  sudo apt-get update -q > /dev/null
  sudo apt-get install -y -q --no-install-recommends xvfb xauth openbox at-spi2-core dbus-x11 python3-gi gir1.2-gtk-3.0 python3-gi-cairo > /dev/null
  ;;
esac
# bk-integration's own code and tests are behind its features.
CRATES="-p bk-computer -p bk-integration -p bk-node -p bk-teamwork --features bk-integration/workspace,bk-integration/plans"
failed=0
case "$(uname)" in
Linux|Darwin)
  # As CI does: the recorded answers are asked of the JavaScript host again on this system.
  for crate in bk-computer bk-integration bk-node bk-teamwork; do
    for file in crates/$crate/tests/generate*.mjs; do
      if [ -f "$file" ]; then (cd crates/$crate && node "tests/$(basename "$file")") > /dev/null 2>&1 || echo "recording $file failed"; fi
    done
  done
  ;;
esac
cargo fmt --all --check || failed=1
cargo clippy $CRATES --all-targets --locked -- -D warnings || failed=1
cargo test $CRATES --locked --no-fail-fast || failed=1
case "$(uname)" in
Linux|Darwin) ;;
*) exit $failed ;;
esac

git fetch -q --depth=1 origin refs/tags/v0.18.3:refs/tags/v0.18.3
git worktree add -q "$RUNNER_TEMP/v0183" v0.18.3
# Its own build folder: cargo takes another copy's files for fresh ones when they share one.
(cd "$RUNNER_TEMP/v0183/rust" && CARGO_TARGET_DIR="$RUNNER_TEMP/target-v0183" cargo build -q -p bk-host --locked)
mkdir -p target && cp "$RUNNER_TEMP/target-v0183/debug/botkins-host" target/host-before
cargo build -q -p bk-host --locked
export BOTKINS_TEST_ENGINE="$(node tests/engine.mjs target/engine)"

bench() { # <driver> <more options of the bench>
  local driver="$1"; shift
  node tests/computer-bench/run.mjs --driver "$driver" --host before=target/host-before --plans today --out target/before.json "$@"
  node tests/computer-bench/run.mjs --driver "$driver" --host after=target/debug/botkins-host --plans today,after --out target/after.json "$@"
}
case "$(uname)" in
Linux)
  node tests/parity/run.mjs --bin-ready --serial --area tools || failed=1
  node ../desktop/scripts/cua-driver.mjs linux x64 target/cua
  cat > target/inner.sh <<SH
export NO_AT_BRIDGE=0 GTK_MODULES=gail:atk-bridge
/usr/libexec/at-spi-bus-launcher --launch-immediately &
openbox > /dev/null 2>&1 &
sleep 2
$(declare -f bench)
bench target/cua/cua-driver
SH
  echo "==== BENCH ===="
  dbus-run-session -- xvfb-run -a -s "-screen 0 1280x900x24" bash target/inner.sh || failed=1
  ;;
Darwin)
  node ../desktop/scripts/cua-driver.mjs darwin arm64 target/cua
  DRIVER=target/cua/CuaDriver.app/Contents/MacOS/cua-driver
  # Why does the app list name no window here? What the driver says about apps and windows.
  cat > target/apps.mjs <<'JS'
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const child = spawn(process.argv[2], ["mcp", "--direct"], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_RS_UPDATE_CHECK: "false", CUA_DRIVER_RS_TELEMETRY_ENABLED: "false" } });
const waiting = new Map();
createInterface({ input: child.stdout }).on("line", (line) => { try { const said = JSON.parse(line); waiting.get(said.id)?.(said.result); } catch {} });
let id = 0;
const rpc = (method, params) => new Promise((done) => { waiting.set(++id, done); child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "probe", version: "1" } });
for (const name of ["list_apps", "list_windows"]) {
  const data = (await rpc("tools/call", { name, arguments: {} }))?.structuredContent ?? {};
  const list = data.apps ?? data.windows ?? [];
  console.log(name, "keys", Object.keys(data).join(","), "count", list.length, JSON.stringify(list.slice(0, 3)));
}
process.exit(0);
JS
  node target/apps.mjs "$DRIVER" || true
  echo "==== BENCH ===="
  bench "$DRIVER" --only form,dialog,two-apps --minutes 3 || failed=1
  ;;
esac
exit $failed
