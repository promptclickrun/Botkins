set -uo pipefail
cargo clippy -q --no-deps -p bk-state -p bk-teamwork -p bk-linksync --all-targets -- -D warnings || exit 1
echo "== RED: the new test with the list as it was"
git fetch -q --depth 1 origin main && git checkout -q FETCH_HEAD -- crates/bk-teamwork/src
if cargo test -q -p bk-teamwork --test child_work > red.txt 2>&1; then cat red.txt; echo "##[error] the new test passes without the fix"; exit 1; fi
grep -vE "^\s*(Compiling|Download)" red.txt | tail -20
