// The contract (contracts/telemetry-v1.json) and the Worker's schema.ts are one thing written twice. Node reads the TypeScript directly.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SCHEMA } from "../src/schema.ts";

const contract = JSON.parse(readFileSync(new URL("../../contracts/telemetry-v1.json", import.meta.url), "utf8"));

function specs() {
  const found = [];
  for (const context of Object.values(SCHEMA.context)) found.push(...Object.values(context));
  for (const source of Object.values(SCHEMA.events)) for (const event of Object.values(source)) found.push(...Object.values(event.props));
  return found;
}
function patterns(node, found = []) {
  if (Array.isArray(node)) node.forEach((item) => patterns(item, found));
  else if (node && typeof node === "object") for (const [key, value] of Object.entries(node)) key === "pattern" && typeof value === "string" ? found.push(value) : patterns(value, found);
  return found;
}

test("schema.ts matches contracts/telemetry-v1.json exactly", () => {
  const { $comment, ...canonical } = contract;
  assert.equal(typeof $comment, "string");
  assert.deepEqual(JSON.parse(JSON.stringify(SCHEMA)), canonical);
});

test("every pattern is anchored and compiles", () => {
  const all = patterns(SCHEMA);
  assert.ok(all.length > 5);
  for (const pattern of all) {
    assert.ok(pattern.startsWith("^") && pattern.endsWith("$"), pattern);
    new RegExp(pattern);
  }
});

test("only value types the validator knows, and every custom pattern is bounded", () => {
  const known = new Set(["ms", "count", "bool", "version", "code", "uuid", "hexuuid", "frames", "enum", "pattern"]);
  for (const spec of specs()) {
    assert.ok(known.has(spec.type), spec.type);
    if (spec.type === "pattern") assert.match(spec.pattern, /\{\d+(,\d+)?\}/);
  }
});

test("relay is RPC-only, and every source has events", () => {
  assert.deepEqual([...SCHEMA.publicSources], ["desktop", "host", "mobile"]);
  assert.deepEqual([...SCHEMA.rpcOnlySources], ["relay"]);
  assert.deepEqual(Object.keys(SCHEMA.events).sort(), ["desktop", "host", "mobile", "relay"]);
});

test("no event or context key names personal or workspace content", () => {
  const banned = /^(text|message|prompt|reply|body|title|name|email|path|file|url|host|ip|address|args|output|chat|user|token|key|secret)$/i;
  for (const context of Object.values(SCHEMA.context)) for (const key of Object.keys(context)) assert.doesNotMatch(key, banned, key);
  for (const source of Object.values(SCHEMA.events)) for (const event of Object.values(source)) for (const key of Object.keys(event.props)) assert.doesNotMatch(key, banned, key);
});
