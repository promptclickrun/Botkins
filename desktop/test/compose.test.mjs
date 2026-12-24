// The Compose file runs one service, the terminal host, from the image a release publishes. No
// profile and no second service: every written command starts just that.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

/** The names directly under a top-level key of the Compose file. */
function under(text, key) {
  const lines = text.slice(text.search(new RegExp("^" + key + ":\\s*$", "m"))).split("\n").slice(1);
  const end = lines.findIndex((line) => /^[^\s#]/.test(line));
  return (end < 0 ? lines : lines.slice(0, end)).map((line) => /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1]).filter(Boolean);
}

test("the Compose file has the terminal host and its one volume, and no profile", () => {
  const compose = read("../docker-compose.yml");
  assert.deepEqual(under(compose, "services"), ["botkins"]);
  assert.deepEqual(under(compose, "volumes"), ["botkins-data"]);
  assert.doesNotMatch(compose, /^\s*profiles:/m);
  assert.match(compose, /^ {4}image: ghcr\.io\/promptclickrun\/botkins:/m);
  assert.match(compose, /^ {6}target: terminal$/m);
});

test("the Dockerfile's last stage is the terminal host, and nothing in it installs Electron or starts the JavaScript host", () => {
  const dockerfile = read("../Dockerfile");
  const stages = [...dockerfile.matchAll(/^FROM .* AS ([a-z-]+)$/gm)].map(([, name]) => name);
  assert.deepEqual(stages, ["botkins-rust", "botkins-programs", "botkins-release-build", "botkins-release", "botkins-files", "terminal"]);
  assert.doesNotMatch(dockerfile, /electron|headless|cli\/botkins\.mjs/i);
});

test("no guide gives a command for a profile of the Compose file", () => {
  for (const path of ["../docker-compose.yml", "../Dockerfile", "../desktop/README.md", "../docs/terminal.md", "../README.md", "../../README.md"]) {
    assert.doesNotMatch(read(path), /--profile\b|COMPOSE_PROFILES/, path);
  }
});
