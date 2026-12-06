import test from "node:test";
import assert from "node:assert/strict";
import { activeSettingsHostId, LOCAL_HOST_ID } from "../desktop/unified-hosts.mjs";

// The rows main.mjs passes in come from RemoteHosts.unifiedEntries(): { host: { id, ... }, snapshot }.
const remotes = [
  { host: { id: "srv-cloud", name: "Botkins Cloud", state: "online" }, snapshot: {} },
  { host: { id: "srv-mac", name: "Mac Studio", state: "online" }, snapshot: {} },
];

test("choosing another computer in Applying to computer sticks", () => {
  assert.equal(activeSettingsHostId("srv-cloud", remotes), "srv-cloud");
  assert.equal(activeSettingsHostId("srv-mac", remotes), "srv-mac");
});

test("this computer, nothing chosen, or a computer no longer in the view falls back to local", () => {
  assert.equal(activeSettingsHostId(LOCAL_HOST_ID, remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId(undefined, remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("", remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("srv-gone", remotes), LOCAL_HOST_ID);
  assert.equal(activeSettingsHostId("srv-cloud", []), LOCAL_HOST_ID);
});
