set -uo pipefail
cargo clippy --version
# Everything at once: a warning doesn't keep what builds on the crate from being looked at.
cargo clippy --workspace --all-targets --locked --keep-going > lints.txt 2>&1; END=$?
grep -vE '^\s*(Compiling|Checking|Downloaded|Downloading)' lints.txt | tail -300
[ $END = 0 ] && ! grep -qE '^warning' lints.txt || { echo "##[error] lints"; exit 1; }
