set -e
cargo fmt --all --check
for c in bk-computer bk-secure bk-integration; do ls crates/$c/tests/generate*.mjs 2>/dev/null || true; done | xargs -P 4 -n 1 sh -c '(cd "$(dirname "$0")/.." && node "tests/$(basename "$0")") > "$0.log" 2>&1 || { echo "$0 failed"; tail -n 5 "$0.log"; }; rm -f "$0.log"'
cargo clippy --locked -p bk-computer -p bk-secure -p bk-integration --all-targets -- -D warnings
cargo test --locked --no-fail-fast -p bk-computer -p bk-secure -p bk-integration
