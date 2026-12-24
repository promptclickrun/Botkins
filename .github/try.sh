set -o pipefail
cargo test --locked -p bk-secure --test credential_choices 2>&1 | grep -E "test result|FAILED|panicked|^error|left:|right:|second name|other capitals" | cut -c1-300
