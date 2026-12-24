set -e; cd crates/bk-memory
cargo test --release --locked -p bk-memory --test cost --no-run
drop() { sync; echo 3 | sudo tee /proc/sys/vm/drop_caches > /dev/null; }
for size in "5 200 20 10 off" "5 200 20 10 all" "15 800 60 15 off" "15 800 60 15 all" "30 2000 150 20 off" "60 4000 300 20 off"; do
  echo "## bots, bank, people, entries a person, sharing: $size"
  rm -rf /tmp/w; node tests/cost.mjs /tmp/w $size; drop
  BOTKINS_COST_DIR=/tmp/w cargo test --release --locked -p bk-memory --test cost -- --ignored --nocapture the_wait 2>/dev/null | grep '^Rust'
done
