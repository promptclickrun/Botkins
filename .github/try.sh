set -o pipefail
cargo test --locked --no-fail-fast -p bk-mcp -p bk-next -p bk-plugins --lib -- certificate_files 2>&1 | grep -E "^test |test result|panicked|left:|right:|^error|^warning" | grep -v "0 passed; 0 failed"
