set -o pipefail
cargo test --locked --no-fail-fast -p bk-secure -p bk-credentials 2>&1 | grep -E "^test |test result|panicked|left:|right:|^error|^warning" | grep -v "0 passed; 0 failed" | grep -E "credential_choices|test result|FAIL|panicked|left|right|error|a_saved_deny|a_newer|an_exact|an_older|reached_another|script_changed"
