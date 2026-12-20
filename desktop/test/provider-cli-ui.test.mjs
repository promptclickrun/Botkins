import assert from "node:assert/strict";
import test from "node:test";
import * as cli from "../src/shared/providerCli.ts";

const copy = (path, state = "ready", extra = {}) => ({ path, version: "1.2.3", source: "npm", state, ...extra });
const scan = (state, selected, candidates = selected ? [selected] : []) => ({ command: "claude", state, selected, candidates, explicit: false, access: [] });

test("Install is offered only for a missing command, and never before the scan answers", () => {
  assert.equal(cli.offersInstall(undefined, false), false);
  assert.equal(cli.offersInstall(scan("missing", null), true), true);
  for (const state of ["ready", "broken", "incompatible"]) assert.equal(cli.offersInstall(scan(state, copy("/a/claude", state)), false), false);
  // No separate command, or an older computer: the provider's own status decides, as before.
  assert.equal(cli.offersInstall(null, false), true);
  assert.equal(cli.offersInstall(null, true), false);
});

test("a typed path must be absolute; the computer checks the file", () => {
  assert.deepEqual(cli.typedCommandPath("  /opt/bin/claude "), { path: "/opt/bin/claude" });
  assert.deepEqual(cli.typedCommandPath("C:\\Tools\\claude.exe"), { path: "C:\\Tools\\claude.exe" });
  assert.deepEqual(cli.typedCommandPath("\\\\server\\share\\claude.cmd"), { path: "\\\\server\\share\\claude.cmd" });
  for (const text of ["", "claude", "bin/claude", "~/bin/claude", "./claude"]) assert.ok("problem" in cli.typedCommandPath(text), text);
});

test("alternatives leave out the selected copy and lines say why a copy can't be used", () => {
  const selected = copy("/a/claude");
  const old = copy("/b/claude", "incompatible", { version: "0.9.0", message: "Needs a newer version." });
  assert.deepEqual(cli.alternatives(scan("ready", selected, [selected, old])), [old]);
  assert.deepEqual(cli.alternatives(scan("broken", null, [selected, old])), [selected, old]);
  assert.equal(cli.candidateLine(selected), "1.2.3 · npm");
  assert.equal(cli.candidateLine(old), "0.9.0 · npm · Needs a newer version.");
  assert.equal(cli.candidateLine(copy("/c/claude", "broken", { version: null, source: null })), "Doesn't run");
});

test("outside-access confirmations name the computer, command, scope and the computer's path", () => {
  const base = scan("ready", copy("/a/claude"));
  const off = { scope: "system", path: "/usr/local/bin", enabled: false, available: true, revision: "r1" };
  const on = { ...off, scope: "user", path: "/home/me/.local/bin", enabled: true };
  const enable = cli.accessConfirmation(base, off, "Studio");
  assert.equal(enable.confirm, "Turn on");
  assert.match(enable.body, /^Studio makes \/a\/claude available at \/usr\/local\/bin for every account/);
  const disable = cli.accessConfirmation(base, on, "Studio");
  assert.equal(disable.confirm, "Turn off");
  assert.match(disable.body, /removes claude from \/home\/me\/\.local\/bin for your account/);
  assert.equal(cli.accessLine({ ...on, message: null }), "On · /home/me/.local/bin");
  assert.equal(cli.accessLine({ ...on, message: "On. Terminals run claude from /home/me/.local/bin." }), "On. Terminals run claude from /home/me/.local/bin.");
});
