set -e
cargo build -p bk-cli --bins --locked 2>&1 | tail -3
node crates/bk-cli/tests/parity.mjs --bin "$PWD/target/debug/botkins" --filter help 2>&1 | grep -E "^FAIL|cases agree"
