// Makes a workspace with many bots and memories, and times the JavaScript host's rebuild on it.
//   node tests/cost.mjs <folder> <bots> <bank entries> <people> <entries a person> <off|people|all> [run]
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mod } from "./lib.mjs";

const [dir, bots, bank, people, each, share, run] = process.argv.slice(2);
const T0 = 1_700_000_000_000;
const WORDS = "prefers window seats on long flights and asks for a quiet table when the family visits the lake house near the old mill every second summer with friends from work who like early walks good coffee and short notes about the garden project".split(" ");
let seed = 7;
const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
const text = () => Array.from({ length: 10 + next(22) }, () => WORDS[next(WORDS.length)]).join(" ");
const ids = Array.from({ length: Number(bots) }, (_, at) => `bot${at}`);
let count = 0;
const entry = (kind, extra) => ({
  v: 1, id: `mem_${String(++count).padStart(26, "0")}`, kind, text: text(), confidence: 0.6 + next(40) / 100, sensitivity: "normal",
  source: { type: "import", importId: "owner-edit", provider: "summary", reviewed: true }, by: "bot", bots: [ids[next(ids.length)]],
  createdAt: T0 + count * 1000, observedAt: T0 + count * 1000, updatedAt: T0 + count * 1000, ...extra,
});
const lines = (list) => list.map((one) => JSON.stringify(one)).join("\n") + "\n";
const owner = join(dir, "memory", "@owner");
mkdirSync(join(owner, "bank"), { recursive: true });
mkdirSync(join(owner, "people"), { recursive: true });
const domains = ["work", "home", "travel", "food", "hobbies", "projects", "preferences", "routines"];
const kinds = ["world", "experience", "opinion", "rule"];
for (const kind of kinds) writeFileSync(join(owner, "bank", `${kind}.jsonl`), lines(Array.from({ length: Math.ceil(bank / kinds.length) }, () => entry(kind, { domain: domains[next(domains.length)] }))));
const index = [];
for (let at = 0; at < Number(people); at++) {
  const slug = `person-${at}`;
  const list = Array.from({ length: Number(each) }, () => entry("person", { subject: { type: "person", slug } }));
  writeFileSync(join(owner, "people", `${slug}.jsonl`), lines(list));
  index.push({ slug, name: `Person ${at}`, aliases: [], relation: "friend", summary: "", lastSeen: T0, mentions: [T0], mentionCount: list.length, bots: [...new Set(list.flatMap((one) => one.bots))], createdAt: T0, updatedAt: T0 });
}
writeFileSync(join(owner, "people", "index.json"), JSON.stringify(index, null, 2));
for (const id of ids) mkdirSync(join(dir, "memory", id), { recursive: true });
const state = { bots: ids.map((id) => ({ id, name: id })), chats: [], runs: [], settings: { continuityShare: share } };
writeFileSync(join(dir, "world.json"), JSON.stringify(state));
if (run) {
  const { rebuildAllPeopleIndexes, rebuildAllDomains } = await mod("people-graph.mjs");
  const ws = { dir, state, bot: (id) => state.bots.find((bot) => bot.id === id) ?? null, active: new Map() };
  for (const [name, work] of [["people", rebuildAllPeopleIndexes], ["domains", rebuildAllDomains]]) {
    const begun = performance.now();
    work(ws, { now: T0 + 86_400_000 });
    console.log(`JavaScript ${name}: ${Math.round(performance.now() - begun)} ms`);
  }
}
