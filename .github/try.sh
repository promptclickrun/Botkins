set -o pipefail
t=crates/bk-secure/tests/credential_choices.rs
echo "== with the usual limit of 8 refusals a minute (macOS is expected to fail here)"
python3 -c 'import sys; p=sys.argv[1]; s=open(p).read(); a="max_failures_per_window: 500, "; assert a in s; open(p,"w").write(s.replace(a,""))' "$t"
cargo test --locked -p bk-secure --test credential_choices a_saved_deny_holds 2>&1 | grep -E "test result|panicked|the limit answered" | cut -c1-300 || true
git checkout -q -- "$t"
echo "== as committed"
status=0
if [ "$RUNNER_OS" != macOS ]; then
  cargo fmt --all --check || status=1
  cargo clippy --locked -p bk-secure -p bk-credentials --all-targets -- -D warnings 2>&1 | tail -3 || status=1
fi
for crate in bk-secure bk-credentials; do
  for record in crates/$crate/tests/generate*.mjs; do
    [ -f "$record" ] && { (cd crates/$crate && node "tests/$(basename "$record")" >/dev/null 2>&1) || echo "not recorded: $record"; }
  done
done
cargo test --locked -p bk-secure -p bk-credentials --no-fail-fast 2>&1 | grep -E "test result|FAILED|panicked|^error|left:|right:|a_saved_deny_holds" | cut -c1-400 || status=1
exit $status
