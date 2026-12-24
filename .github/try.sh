set -e
cd crates/bk-memory
cargo test --release --locked -p bk-memory --test cost --no-run
for size in "5 200 20 10" "15 800 60 15" "30 2000 150 20" "60 4000 300 20"; do for share in off all; do
  echo "## bots, bank, people, entries a person: $size, sharing $share"
  rm -rf /tmp/w; node tests/cost.mjs /tmp/w $size $share run; (cd /tmp/w && find memory -path '*derived*' -type f | sort | xargs cat | sha256sum; find memory -path '*derived*' -type f | wc -l; find memory -path '*derived*' -type f -delete)
  BOTKINS_COST_DIR=/tmp/w cargo test --release --locked -p bk-memory --test cost -- --ignored --nocapture 2>/dev/null | grep '^Rust'; (cd /tmp/w && find memory -path '*derived*' -type f | sort | xargs cat | sha256sum)
done; done
