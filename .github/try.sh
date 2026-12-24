# Each failure shown with the right place slowed (the old code fails, the new passes), then 100 runs of each as it is.
# Nothing slowed is committed. HEAD^ is the commit of main this stands on.
FAIL=0
git fetch -q --depth=2 origin "$GITHUB_SHA"
G=crates/bk-browser/src/guard.rs
C=crates/bk-plugins/src/plugin_catalog.rs
OT=crates/bk-checkout/tests/order_proof.rs
CT=crates/bk-plugins/tests/catalog.rs
CO="cargo test -p bk-checkout --locked --test order_proof --no-fail-fast"
PL="cargo test -p bk-plugins --locked --test catalog --no-fail-fast"
put() { perl -0pi -e "$2 or die qq(nothing to change\n)" "$1" || { echo "COULD NOT CHANGE $1"; FAIL=1; }; }
old() { git checkout -q HEAD^ -- "$1"; }
back() { git checkout -q HEAD -- $G $C $OT $CT; }
slow_all() { put $G 's/(async fn decide\([^\n]*\n)/$1    if !params.at("request").text("url").is_some_and(|url| url.ends_with("\/away")) {\n        tokio::time::sleep(std::time::Duration::from_millis(300)).await;\n    }\n/'; }
slow_click() { put $G 's/(async fn decide\([^\n]*\n)/$1    if params.at("request").text("url").is_some_and(|url| url.ends_with("\/click")) {\n        tokio::time::sleep(std::time::Duration::from_millis(300)).await;\n    }\n/'; }
slow_side() { put $C 's/(let _ = catalog\.ensure_agents\(&id, true\)\.await;)/tokio::time::sleep(std::time::Duration::from_millis(200)).await; $1/'; }
# A save that still holds an old agentsAt is slow to reach the disk.
slow_save() { put $C 's/("folders": state\.folders,\n\s*\}\);\n\s*drop\(state\);\n)/$1        if document["marketplaces"].as_array().is_some_and(|all| all.iter().any(|one| one["agentsAt"].as_i64().zip(one["updatedAt"].as_i64()).is_some_and(|(agents, updated)| agents < updated))) {\n            std::thread::sleep(std::time::Duration::from_millis(40));\n        }\n/'; }
no_lock() { put $C 's/\n[^\n]*let _one = locked\(&self\.inner\.saving\);//'; }
show() { grep -E "^test .*FAILED|panicked at|^ +left:|^ +right:|^ +(rust|node):|differs at|never asked|^test result|skipped: no Chrome" out.txt | cut -c1-260 | head -40; }
red() { echo "---- EXPECT RED: $1"; shift; if "$@" > out.txt 2>&1; then echo "NOT RED"; tail -30 out.txt; FAIL=1; elif grep -q "test result: FAILED" out.txt; then echo "red"; show; else echo "BROKE, not a failing test"; tail -40 out.txt; FAIL=1; fi; back; }
green() { echo "---- EXPECT GREEN: $1"; shift; if "$@" > out.txt 2>&1; then echo "green"; show; else echo "NOT GREEN"; show; tail -40 out.txt; FAIL=1; fi; back; }
many() { echo "---- 100 TIMES: $1"; shift; for i in $(seq 100); do "$@" > out.txt 2>&1 || { echo "FAILED at run $i"; show; tail -60 out.txt; FAIL=1; return; }; done; echo "passed $i of 100"; show | tail -2; }

if [ "$RUNNER_OS" = Linux ]; then
  # As CI does: the JavaScript host is asked again on this system, since these answers hold paths and names of the one they were given on.
  for g in crates/bk-plugins/tests/generate*.mjs; do (cd crates/bk-plugins && node "tests/$(basename "$g")") > gen.log 2>&1 || { echo "COULD NOT RECORD $g"; tail -5 gen.log; FAIL=1; }; done
  rm -f gen.log out.txt
  green "format" cargo fmt --all --check
  green "clippy" cargo clippy -p bk-checkout -p bk-plugins --all-targets --locked -- -D warnings
  green "all tests of both crates" cargo test -p bk-checkout -p bk-plugins --locked --no-fail-fast
fi

old $OT; slow_all; red "checkout, old test, every request but the leave 300 ms late" $CO
old $OT; slow_click; red "checkout, old test, only the click 300 ms late" $CO
slow_all; green "checkout, new test, every request but the leave 300 ms late" $CO
slow_click; green "checkout, new test, only the click 300 ms late" $CO

if [ "$RUNNER_OS" = Linux ]; then
  old $CT; slow_side; red "plugins, old test, the side read 200 ms late" $PL
  slow_side; green "plugins, new test, the side read 200 ms late" $PL
  no_lock; slow_save; red "plugins, new test, saves not in turn, an old copy slow to land" $PL
  slow_save; green "plugins, new test, saves in turn, an old copy slow to land" $PL
  slow_side; slow_save; green "plugins, new test, both slow" $PL
fi

back
git status --short --untracked-files=no
many "checkout order proof" $CO
if [ "$RUNNER_OS" = Linux ]; then many "plugin catalog" $PL; fi
exit $FAIL
