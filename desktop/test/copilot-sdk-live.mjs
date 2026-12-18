// Explicit network smoke: node test/copilot-sdk-live.mjs. No sign-in or inference.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { ProviderCliUpdates } from "../desktop/providers/cli-updates.mjs";
import { Providers } from "../desktop/providers/index.mjs";

const root = await mkdtemp(join(process.cwd(), ".sdk-smoke-"));
const make = () => new CopilotProvider({ baseDirectory: join(root, "copilot"), github: () => ({ useLoggedInUser: false }) });
let provider = make();
try {
  const providers = new Providers([provider]);
  providers.configure({ enabled: () => true });
  const updates = new ProviderCliUpdates({ providers });
  const status = await updates.checkOne(provider.id, { force: true });
  assert.ok(status.canUpdate && status.latestVersion);
  if (!status.updateAvailable) {
    console.log("No newer compatible SDK or CLI published; skipped install.");
  } else {
    await provider.client();
    const result = await updates.update(provider.id, { wait: true });
    assert.equal(result.version, status.latestVersion);
    if (status.runtime.updateAvailable) assert.ok(semver.gte(result.runtime.installedVersion, status.runtime.latestVersion));
    assert.equal((await (await provider.client()).ping("updated")).message, "pong: updated");
    await provider.stop();
    provider = make();
    assert.equal((await (await provider.client()).ping("restart")).message, "pong: restart");
    assert.equal(await provider.cliInfo().version(), result.version);
    assert.equal((await provider.status()).version, result.runtime.installedVersion);
    assert.equal((await (await provider.relay().runtime()).getStatus()).version, result.runtime.installedVersion);
    console.log(`Verified SDK ${result.version} and CLI ${result.runtime.installedVersion} on restart and through the relay.`);
  }
} finally {
  await provider.stop();
  await rm(root, { recursive: true, force: true });
}
