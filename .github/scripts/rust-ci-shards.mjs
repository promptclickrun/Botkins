// Balance crate-level execution by the largest observed test runtime across Linux, macOS
// and Windows, from GitHub Actions run 52623252161. A new crate still runs by default.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

export const shardCount = 2;
const weights = {
  "bk-acp": 12,
  "bk-base": 12,
  "bk-browser": 97,
  "bk-bundles": 126,
  "bk-cards": 12,
  "bk-care": 15,
  "bk-channels": 57,
  "bk-checkout": 290,
  "bk-claude": 138,
  "bk-claude-artifacts": 12,
  "bk-codex": 23,
  "bk-compute": 41,
  "bk-computer": 17,
  "bk-control": 218,
  "bk-credentials": 35,
  "bk-engine": 61,
  "bk-fleet": 14,
  "bk-guests": 19,
  "bk-host": 168,
  "bk-images": 72,
  "bk-inbox": 13,
  "bk-integration": 42,
  "bk-learning": 14,
  "bk-linkhost": 11,
  "bk-linksync": 30,
  "bk-mac": 31,
  "bk-mcp": 15,
  "bk-memory-import": 10,
  "bk-next": 40,
  "bk-payments": 20,
  "bk-plans": 24,
  "bk-plugins": 31,
  "bk-prefs": 44,
  "bk-proactive": 14,
  "bk-profile": 34,
  "bk-projects": 22,
  "bk-recipes": 52,
  "bk-relay": 45,
  "bk-router": 20,
  "bk-routines": 15,
  "bk-skills": 15,
  "bk-state": 45,
  "bk-talk": 11,
  "bk-tasks": 30,
  "bk-team": 24,
  "bk-teamwork": 22,
  "bk-upkeep": 25,
  "bk-voice": 20,
  "bk-wiki": 26,
  "bk-window": 21,
};
export function listCrates() {
  const folder = new URL("../../rust/crates/", import.meta.url);
  return readdirSync(folder, { withFileTypes: true }).filter(entry => entry.isDirectory() && existsSync(new URL(`${entry.name}/Cargo.toml`, folder)))
    .map(entry => {
      const text = readFileSync(new URL(`${entry.name}/Cargo.toml`, folder), "utf8");
      const name = /^name\s*=\s*"([^"]+)"/m.exec(text)?.[1];
      if (!name) throw Error(`Missing package name in ${entry.name}`);
      return name;
    }).sort();
}

export function planShards(names, platform) {
  if (!["Linux", "macOS", "Windows"].includes(platform)) throw Error(`Unknown runner platform: ${platform}`);
  if (new Set(names).size !== names.length || names.some(name => !/^bk-[a-z0-9-]+$/.test(name))) throw Error("Invalid crate names");
  const pending = names.filter(name => platform !== "Windows" || name !== "bk-cli").sort((a, b) => (weights[b] ?? 5) - (weights[a] ?? 5) || a.localeCompare(b));
  const result = Array.from({ length: shardCount }, () => ({ weight: 0, names: [] }));
  for (const name of pending) {
    const next = result.reduce((a, b) => a.weight <= b.weight ? a : b);
    next.names.push(name);
    next.weight += weights[name] ?? 5;
  }
  return result.map(shard => shard.names.sort());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [platform, index] = process.argv.slice(2), shard = Number(index);
  if (!Number.isInteger(shard) || shard < 1 || shard > shardCount) throw Error("Invalid shard index");
  const selected = planShards(listCrates(), platform)[shard - 1];
  if (!selected.length) throw Error("Empty shard");
  console.log(selected.join(" "));
}
