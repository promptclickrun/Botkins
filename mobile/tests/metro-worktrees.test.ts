import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

test("Expo DOM transforms are shared within a checkout, never across worktrees or Metro versions", () => {
  const source = readFileSync(new URL("../metro.config.js", import.meta.url), "utf8");
  const load = createRequire(import.meta.url);
  function key(root: string, version = "1.0") {
    const module = { exports: { cacheVersion: "" } };
    runInNewContext(source, {
      __dirname: root, module, process,
      require(id: string) {
        if (id === "expo/metro-config") return { getDefaultConfig: () => ({ cacheVersion: version, resolver: {} }) };
        if (id === "node:child_process") return { execFileSync() {} };
        return load(id);
      },
    });
    return module.exports.cacheVersion;
  }
  assert.equal(key("/a/mobile"), key("/a/mobile"));
  assert.notEqual(key("/a/mobile"), key("/b/mobile"));
  assert.notEqual(key("/a/mobile"), key("/a/mobile", "2.0"));
});
