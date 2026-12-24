set -uo pipefail
C="-p bk-linksync -p bk-engine -p bk-teamwork -p bk-state"
cargo fmt --all --check || exit 1
cargo test --no-fail-fast $C 2>&1 | grep -vE '^test .* ok$|^\s*(Compiling|Downloaded|Downloading)|^$' | tail -150; [ "${PIPESTATUS[0]}" = 0 ] || exit 1
cargo clippy -q --no-deps $C --all-targets -- -D warnings || exit 1
echo "== RED: a page takes over a turn that changed"
cp crates/bk-linksync/src/parts.rs parts.first
sed -i 's/.filter(|(id, _)| !changed.contains(id)).collect()/.filter(|(id, _)| !changed.contains(id) || !id.is_empty()).collect()/' crates/bk-linksync/src/parts.rs; ! cmp -s parts.first crates/bk-linksync/src/parts.rs || exit 1
if cargo test -p bk-linksync --test parts > red.txt 2>&1; then tail -20 red.txt; echo "##[error] no test sees a turn that is out of date"; exit 1; fi
grep -E "^test .*FAILED|panicked|test result|^error" red.txt | cut -c1-300; grep -q "test result: FAILED" red.txt || { echo "##[error] it did not run"; exit 1; }
cp parts.first crates/bk-linksync/src/parts.rs; touch crates/bk-linksync/src/parts.rs
echo "== RED: one connection for all"
cp crates/bk-state/src/store.rs store.kept
sed -i 's/let connection = self.histories.lock();/let connection = self.connection.lock();/' crates/bk-state/src/store.rs; ! cmp -s store.kept crates/bk-state/src/store.rs || exit 1
if cargo test -p bk-state --test store a_history_is_read_back > red.txt 2>&1; then tail -20 red.txt; echo "##[error] the new test passes without the fix"; exit 1; fi
grep -E "panicked|test result|^error" red.txt | cut -c1-300; grep -q "test result: FAILED" red.txt || { echo "##[error] it did not run"; exit 1; }
cp store.kept crates/bk-state/src/store.rs
echo "== RED: steps that are kept although they changed"
cp crates/bk-teamwork/src/rows.rs rows.kept
python3 - <<'P'
p='crates/bk-teamwork/src/rows.rs'; s=open(p).read()
a=".filter(|held| held.version == version)"
assert s.count(a)==1
open(p,'w').write(s.replace(a,".filter(|held| held.version <= u64::MAX)"))
P
if cargo test --test child_work -p bk-teamwork a_list_from_kept > red.txt 2>&1; then tail -20 red.txt; echo "##[error] the random test doesn't see steps that are out of date"; exit 1; fi
grep -E "panicked|test result|^error" red.txt | cut -c1-300; grep -q "test result: FAILED" red.txt || { echo "##[error] it did not run"; exit 1; }
cp rows.kept crates/bk-teamwork/src/rows.rs
echo "== RED: rows that are never made again for another model"
cp crates/bk-linksync/src/parts.rs parts.kept
python3 - <<'P'
p='crates/bk-linksync/src/parts.rs'; s=open(p).read()
a="let anew = asked || (all && held.is_some_and(other_model));"
assert s.count(a)==1
open(p,'w').write(s.replace(a,"let _ = &other_model;\n            let anew = asked;"))
P
if cargo test --test parts -p bk-linksync parts_that_are_kept > red.txt 2>&1; then tail -20 red.txt; echo "##[error] the random test doesn't see a row that is out of date"; exit 1; fi
grep -E "panicked|test result|^error" red.txt | cut -c1-300; grep -q "test result: FAILED" red.txt || { echo "##[error] it did not run"; exit 1; }
cp parts.kept crates/bk-linksync/src/parts.rs; touch crates/bk-linksync/src/parts.rs
echo "== RED: the new test with the parts as they were"
python3 - <<'P'
import re
p='crates/bk-linksync/src/parts.rs'; s=open(p).read()
i=s.index("            let held = self.chats.get(id);\n"); j=s.index("            made += 1;")
s=s[:i]+"            if !(all || wanted.contains(id) || (lists && !self.chats.contains_key(id))) {\n                continue;\n            }\n"+s[j:]
open(p,'w').write(s)
P
if cargo test -q -p bk-linksync --test parts > red.txt 2>&1; then cat red.txt; echo "##[error] the new test passes without the fix"; exit 1; fi
grep -E "panicked|test result|^error" red.txt | cut -c1-300; grep -q "test result: FAILED" red.txt
