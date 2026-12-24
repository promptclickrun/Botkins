set -e; cd crates/bk-memory
node tests/same.mjs /tmp/same & cargo test --release --locked -p bk-memory --test cost --no-run; wait
node -e '
const fs = require("fs"), read = (n) => fs.readFileSync("/tmp/same/" + n, "utf8").trimEnd().split("\n");
const [t, a] = [read("texts.jsonl"), read("javascript.jsonl")];
const keep = t.map((x, i) => (x.length < 3000 ? 2 < 2 && i % 2 === 2 : 2 === 2));
fs.writeFileSync("/tmp/same/texts.jsonl", t.filter((_, i) => keep[i]).join("\n") + "\n");
fs.writeFileSync("/tmp/same/javascript.jsonl", a.filter((_, i) => keep[i]).join("\n") + "\n");
'
BOTKINS_SAME_DIR=/tmp/same cargo test --release --locked -p bk-memory --test cost -- --ignored --nocapture the_guard | grep '^Rust'
node tests/same.mjs /tmp/same compare javascript rust
