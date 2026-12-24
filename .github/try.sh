set -euo pipefail
sudo apt-get install -y -q libdbus-1-dev pkg-config > /dev/null 2>&1 || true
export CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_STRIP=none
B=$RUNNER_TEMP; export BOTKINS_TEST_ENGINE=$(node tests/engine.mjs "$B/engine")
cp crates/bk-teamwork/src/rows.rs "$B/rows.rs"
python3 - <<'P'
p='crates/bk-teamwork/src/rows.rs'; s=open(p).read()
a="        self.0.lock().retain(|run, _| listed.contains(run));\n"
assert s.count(a)==1
s=s.replace(a,a+'''        let held = self.0.lock();
        let text = |text: &Option<String>| text.as_ref().map_or(0, String::len);
        let steps: usize = held.values().map(|glance| glance.steps.len()).sum();
        let bytes: usize = held.iter().map(|(run, glance)| run.len() + 64 + glance.steps.iter().map(|step| std::mem::size_of::<Step>() + step.id.len() + text(&step.name) + text(&step.label) + text(&step.status) + step.extra.iter().map(|(key, value)| 96 + key.len() + js::stringify(value).len()).sum::<usize>()).sum::<usize>()).sum();
        eprintln!("KEPT {} runs, {steps} steps, {} KB", held.len(), bytes / 1024);
''')
open(p,'w').write(s)
P
cargo build --release -p bk-host 2>&1 | grep -vE "^\s*(Compiling|Download)" | tail -30; cp "$B/rows.rs" crates/bk-teamwork/src/rows.rs; mkdir -p "$B/after" "$B/before"; cp target/release/botkins-host "$B/after/"
git fetch -q --depth 1 origin main
git diff --relative --name-only HEAD FETCH_HEAD -- crates | grep -vE '/tests/|bk-state/|bk-linksync/src/parts.rs' > back.txt || true; echo "as on main for the time before:"; cat back.txt
xargs git checkout -q FETCH_HEAD -- < back.txt
python3 - <<'P'
p='crates/bk-linksync/src/parts.rs'; s=open(p).read()
i=s.index("            let held = self.chats.get(id);\n"); j=s.index("            made += 1;")
s=s[:i]+"            if !(all || wanted.contains(id) || (lists && !self.chats.contains_key(id))) {\n                continue;\n            }\n"+s[j:]
open(p,'w').write(s)
P
cargo build --release -p bk-host 2>&1 | grep -vE "^\s*(Compiling|Download)" | tail -30
cp target/release/botkins-host "$B/before/"; nproc
PROGRAM="$B/before/botkins-host" node tests/parity/large.mjs "$B/large" --bin-ready
cat > tests/parity/parts-cost.mjs <<'M'
import { hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";
const model = await startModel(() => "Fine.");
const host = await startRust({ folder: process.argv[2], program: process.env.PROGRAM, env: { BOTKINS_LOG: "warn,bk_linksync=debug" } });
const h = await hostFor(host, model);
let from = 0;
const all = [];
const said = (what, count = true) => {
  const lines = host.log().slice(from).split("\n").map((line) => line.replace(/\x1b\[[0-9;]*m/g, "")); from = host.log().length;
  const took = lines.map((line) => [Number(/the parts took (\d+) ms/.exec(line)?.[1]), line]).filter(([ms]) => Number.isFinite(ms)).sort((a, b) => a[0] - b[0]);
  if (count) all.push(...took.map(([ms]) => ms));
  console.log("== " + what + ": " + took.length + " builds, median " + took[took.length >> 1]?.[0] + " ms, longest " + took.at(-1)?.[0] + " ms");
  for (const [, line] of took.slice(-2)) console.log("   " + line.slice(line.indexOf("the parts")).slice(0, 330));
  for (const line of lines.filter((line) => line.includes("the state was held")).slice(-2)) console.log("   " + line.slice(line.indexOf("[slow]")));
};
said("start and the first parts", false);
const bots = h.parts.bots;
for (const bot of bots) await h.raw("setBotProactive", bot.id, { enabled: true, every: 60, maxPerDay: 3, watch: ["runs", "tasks"], deliver: "feed", instructions: "Tell me about the garden." });
await h.sleep(3000); said("Proactive for every bot", false);
const chat = await h.raw("createChat", bots[0].id).then((made) => made?.id ?? made);
await h.sleep(25000); said("quiet", false);
const each = async (what, times, rest, act) => { for (let at = 0; at < times; at++) { await act(at); await h.sleep(rest); } said(what + ", " + times + " times, " + rest / 1000 + " s apart"); };
await each("a setting", 4, 1500, (at) => h.raw("setPreferences", { repliesMax: 3 + (at % 2) }));
await each("a setting", 3, 24000, (at) => h.raw("setPreferences", { repliesMax: 5 + (at % 2) }));
await each("a bot", 3, 24000, (at) => h.raw("updateBot", bots[1].id, { instructions: "Answer, number " + at }));
await each("a chat's flag", 3, 24000, (at) => h.raw("setChatFlags", chat, { pinned: at % 2 === 0 }));
await each("a turn", 4, 1500, (at) => h.turn(chat, "Hello " + at));
await each("a turn", 5, 24000, (at) => h.turn(chat, "Hello again " + at));
all.sort((a, b) => a - b);
console.log("ALL: " + all.length + " builds, median " + all[all.length >> 1] + " ms, longest " + all.at(-1) + " ms, 250 ms and more: " + all.filter((ms) => ms >= 250).length + ", in all " + all.reduce((a, b) => a + b, 0) + " ms");
const { execFileSync } = await import("node:child_process");
console.log("STEPS KEPT: " + (host.log().split("\n").filter((line) => line.includes("KEPT ")).at(-1) ?? "none"));
console.log("MEMORY of the workspace process: " + Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(host.pid("workspace"))], { encoding: "utf8" })) / 1024) + " MB");
await model.close?.(); await host.stop(); process.exit(0);
M
for which in before after; do echo "######## $which"; rm -rf "$B/run"; cp -a "$B/large" "$B/run"; PROGRAM="$B/$which/botkins-host" node tests/parity/parts-cost.mjs "$B/run"; done
