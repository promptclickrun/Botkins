set -e
cargo fmt --all --check
cargo clippy --locked -p bk-memory -p bk-upkeep -p bk-bundles -p bk-integration --all-targets -- -D warnings
cargo test --locked --no-fail-fast -p bk-memory -p bk-upkeep -p bk-bundles -p bk-memory-import
cd crates/bk-memory
cargo test --release --locked -p bk-memory --test cost --no-run
drop() { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; }
for size in "5 300 20 10" "15 800 60 15" "30 2000 150 20" "60 4000 300 20"; do for share in off all; do
  echo "## bots, bank, people, entries a person: $size, sharing $share"
  rm -rf /tmp/w; node tests/cost.mjs /tmp/w $size $share; drop; 
  for round in "nothing made yet, cold files" "nothing changed, warm files"; do echo "-- $round"
    BOTKINS_COST_DIR=/tmp/w cargo test --release --locked -p bk-memory --test cost -- --ignored --nocapture 2>/dev/null | grep '^Rust'; (cd /tmp/w && find memory -path '*derived*' -type f | sort | xargs cat | sha256sum)
  done
done; done
