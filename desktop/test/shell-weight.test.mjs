// The shell around the Botkins host loads its own files and little else. One import of a module of the
// old host (preferences.mjs, sidepane.mjs) brought a hundred others into the app's main process.
import assert from "node:assert/strict";
import { test } from "node:test";
import { appModules } from "../scripts/stage-app.mjs";

test("the shell loads no module of the JavaScript host", () => {
  const { loaded } = appModules();
  const host = loaded.filter((file) => /^desktop\/(harness|providers\/(?!provider\.mjs)|browser\/chromium|terminal|channels|workflows|decisions|router-policy)/.test(file) || /^desktop\/(workspace|runtime|preferences|sidepane|child-work|summaries)\.mjs$/.test(file));
  assert.deepEqual(host, []);
  assert.ok(loaded.length < 80, loaded.length + " files");
});
