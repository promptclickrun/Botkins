set -o pipefail
cargo test --locked -p bk-secure --test credential_choices 2>&1 | grep -E "^test |test result|panicked|left:|right:|^error" -A2 | tail -60
