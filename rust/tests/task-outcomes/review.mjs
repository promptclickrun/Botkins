// Local review of redacted held-out examples. No access to the key is
// required to compare the ballots or resolve differences.
import assert from "node:assert/strict";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import contract from "./contract.json" with { type: "json" };

const dimensions = ["accuracy", "completeness", "relevance", "usability"];
const all = [...dimensions, "critical"];
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const filled = (s) => typeof s === "string" && s.trim().length > 0;
const identifier = (s) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(s);
const blank = () => ({ choice: "", reason: "" });

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

export function coverage(pairs) {
  return digest(pairs.map(({ scenario, critical }) => [scenario, critical]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

export function prepare({ pairs, family, sanitized, pool, registration = null }) {
  assert(sanitized === true && pool === "held-out" && identifier(family), "supply one sanitized held-out family");
  assert(Array.isArray(pairs) && pairs.length === new Set(pairs.map((p) => p.scenario)).size, "supply distinct scenarios");
  for (const p of pairs) {
    assert(filled(p.scenario) && filled(p.task) && typeof p.critical === "boolean", "missing task or critical case flag");
    assert(typeof p.control === "string" && typeof p.candidate === "string", "use an empty string for an undelivered answer");
  }
  const ordinary = shuffle(pairs.filter((p) => !p.critical));
  assert(ordinary.length >= contract.reviewPairs, "insufficient ordinary pairs");
  const selected = shuffle([...ordinary.slice(0, contract.reviewPairs), ...pairs.filter((p) => p.critical)]);
  const left = Math.floor((selected.length + randomInt(2)) / 2);
  const positions = shuffle(selected.map((_, i) => (i < left ? "left" : "right")));
  const key = { family, registration, coverage: coverage(pairs), nonce: randomUUID(), pairs: [] };
  const visible = selected.map(({ scenario, task, critical, control, candidate }, i) => {
    const id = randomUUID();
    const side = positions[i];
    key.pairs.push({ id, scenario, critical, candidate: side });
    return { id, task, left: side === "left" ? candidate : control, right: side === "right" ? candidate : control };
  });
  const packet = { commitment: digest(key), pairs: visible };
  const ballot = {
    packet: digest(packet),
    reviewer: "",
    pairs: visible.map(({ id }) => ({ id, ...Object.fromEntries(all.map((d) => [d, blank()])) })),
  };
  return { packet, ballot, key };
}

function check(d, vote) {
  const choices = d === "critical" ? ["left", "right", "both", "neither"] : ["left", "right", "tie"];
  assert(choices.includes(vote?.choice) && filled(vote.reason), "missing choice or reason for " + d);
}

function readVotes(packet, votes) {
  assert(votes.packet === digest(packet) && identifier(votes.reviewer), "wrong packet or missing reviewer pseudonym");
  const map = new Map(votes.pairs.map((p) => [p.id, p]));
  assert(map.size === votes.pairs.length && map.size === packet.pairs.length, "missing or duplicate ballot entries");
  for (const { id } of packet.pairs) for (const d of all) check(d, map.get(id)?.[d]);
  return map;
}

export function disagreements(packet, first, second) {
  const a = readVotes(packet, first);
  const b = readVotes(packet, second);
  assert(first.reviewer !== second.reviewer, "two different reviewers required");
  const conflicts = [];
  for (const { id } of packet.pairs)
    for (const dimension of all) {
      const x = a.get(id)[dimension],
        y = b.get(id)[dimension];
      if (x.choice !== y.choice) conflicts.push({ id, dimension, first: x, second: y, resolution: blank() });
    }
  return { ballots: digest([first, second]), conflicts };
}

export function finish(packet, key, first, second, resolved) {
  const expected = disagreements(packet, first, second);
  const decisions = new Map();
  if (expected.conflicts.length || resolved) {
    assert(resolved?.ballots === expected.ballots && resolved.conflicts?.length === expected.conflicts.length, "missing or stale resolution");
    for (const [i, conflict] of expected.conflicts.entries()) {
      const { resolution, ...rest } = resolved.conflicts[i];
      assert.deepEqual({ ...rest, resolution: blank() }, conflict, "resolve only the supplied differences");
      check(conflict.dimension, resolution);
      decisions.set(conflict.id + conflict.dimension, resolution.choice);
    }
  }

  assert(digest(key) === packet.commitment, "key does not match this packet");
  const votes = new Map(first.pairs.map((p) => [p.id, p]));
  const review = {
    registration: key.registration,
    coverage: key.coverage,
    pairs: key.pairs.length,
    blinded: true,
    independent: 2,
    resolved: true,
    allCritical: true,
    criticalErrors: 0,
  };
  for (const d of dimensions) review[d] = { wins: 0, losses: 0, ties: 0 };
  for (const { id, candidate } of key.pairs) {
    const choice = (d) => decisions.get(id + d) ?? votes.get(id)[d].choice;
    const critical = choice("critical");
    if (critical === candidate || critical === "both") review.criticalErrors++;
    for (const d of dimensions) review[d][choice(d) === candidate ? "wins" : choice(d) === "tie" ? "ties" : "losses"]++;
  }
  return { family: key.family, review };
}

const load = async (f) => JSON.parse(await readFile(f, "utf8"));
async function main([mode, ...args]) {
  if (mode === "prepare" && args.length === 2) {
    const [source, dir] = args;
    const record = prepare(await load(source));
    await mkdir(dir, { mode: 0o700 });
    for (const [name, data] of Object.entries(record)) {
      await writeFile(join(dir, name + ".json"), JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    }
    return;
  }
  assert(
    (mode === "compare" && args.length === 3) || (mode === "finish" && [3, 4].includes(args.length)),
    "supply a review directory, two scored ballots and optionally the resolved differences",
  );
  const [dir, one, two, settled] = args;
  const packet = await load(join(dir, "packet.json"));
  const a = await load(one),
    b = await load(two);
  const out =
    mode === "compare" ? disagreements(packet, a, b) : finish(packet, await load(join(dir, "key.json")), a, b, settled && (await load(settled)));
  console.log(JSON.stringify(out, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
