import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { deviceCall } from "../desktop/device-call.mjs";
import { LinkHost } from "../desktop/link/server.mjs";
import { LinkClient, pair } from "../desktop/remote/link-client.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

test("two paired owners share a choice draft and only one Send releases the group", { timeout: 15000 }, async t => {
  const dir = tempDir(t);
  let link;
  const workspace = new Workspace(join(dir, "workspace"), fakeClient().client, () => link?.changed());
  const chat = workspace.chat(workspace.createChat("pip"));
  chat.approval = "ask";
  link = new LinkHost({ dir: join(dir, "link"), port: 0, relay: false, backend: {
    info: () => ({ app: "botkins" }), snapshot: () => workspace.snapshot(), subscribe: () => () => {},
    call: deviceCall({ workspace, folders: {}, handlers: {
      respond: (id, answer, person) => workspace.interactions.respond(id, answer, true, person),
    } }),
  } });
  const owners = [];
  t.after(async () => {
    for (const { client } of owners) client.stop();
    await link.stop();
  });
  await link.setEnabled(true);
  // Capture the notification before sealing, without contacting a push service.
  const alerts = [];
  t.mock.method(link.push, "alert", (deviceId, _record, content) => ({ deviceId, content }));
  t.mock.method(link.push, "send", items => alerts.push(...items));
  for (const platform of ["ios", "android"]) {
    const device = await pair(fetch, { hosts: ["127.0.0.1:" + link.port], code: link.startPairing().code }, { name: platform, platform });
    const parts = {};
    const client = new LinkClient(device, { fetch, onState() {}, onParts: changes => Object.assign(parts, changes) });
    owners.push({ client, parts, id: device.deviceId });
    client.start();
    client.watch([chat.id]);
  }
  const [one, two] = owners;
  const detail = "chat:" + chat.id;
  await t.waitFor(() => assert.ok(owners.every(owner => owner.parts[detail])));
  link.store.setPush(one.id, { prefs: { previews: true, requests: true }, activities: {} });
  link.push.look();
  const pending = workspace.interactions.stage(chat, { run: { id: "turn" } }, [
    { kind: "permission", request: { title: "Write report", kind: "write", preview: "private preview" } },
    { kind: "question", request: { question: "Which?", choices: ["One", "Two"], allowFreeform: false } },
  ]);
  link.push.look();
  const group = owner => owner.parts.live?.requests[0]?.group;
  await t.waitFor(() => assert.ok(owners.every(owner => group(owner)?.revision === 1)));
  assert.deepEqual(group(one), group(two));
  const { groupId, revision, items: [permission, question] } = group(one);
  // A Promise would hide a second attempt to release the same stage.
  const release = t.mock.method(workspace.interactions.entries.get(groupId), "resolve");
  const edit = { action: "draftGroup", groupId, revision, requestId: question.id, stepId: "", indices: [1], skipped: false };
  const send = (submissionId, action, revision) => ({ action: "submitGroup", groupId, revision, submissionId, responses: [
    { requestId: permission.id, action }, { requestId: question.id, action: "answer", value: "Two" },
  ] });
  const respond = (owner, answer) => owner.client.call("respond", groupId, answer);
  await respond(one, edit);
  await t.waitFor(() => assert.ok(owners.every(owner => group(owner)?.revision === 2)));
  for (const owner of owners) assert.deepEqual(group(owner).draft, { [JSON.stringify([question.id, ""])]: { indices: [1], skipped: false } });
  await assert.rejects(respond(two, { ...edit, indices: [0] }), /changed/);
  await assert.rejects(respond(two, send("stale", "approve", revision)), /current group/);
  assert.equal(release.mock.callCount(), 0);
  assert.equal(chat.messages.length, 0);
  link.push.look();
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].deviceId, one.id);
  assert.deepEqual(alerts[0].content.q, { id: groupId, k: "open", t: "2 requests" });
  assert.doesNotMatch(JSON.stringify(alerts), /private preview|Write report|Which\?|Two/);

  const submissions = [send("first", "approve", group(one).revision), send("second", "deny", group(two).revision)];
  const results = await Promise.allSettled(owners.map((owner, i) => respond(owner, submissions[i])));
  const winner = results.findIndex(result => result.status === "fulfilled");
  assert.notEqual(winner, -1, JSON.stringify(results));
  const loser = results[1 - winner];
  assert.equal(loser.status, "rejected");
  assert.match(loser.reason.message, /closed/);
  const receipt = { groupId, submissionId: submissions[winner].submissionId, decisions: [winner === 0 ? "Allow once" : "Deny", "Answered"] };
  assert.deepEqual(results[winner].value, receipt);
  assert.deepEqual(await respond(owners[winner], submissions[winner]), receipt);
  assert.equal(release.mock.callCount(), 1);
  assert.deepEqual((await pending).map(result => result.allow ?? result.answer), [winner === 0, "Two"]);
  await t.waitFor(() => assert.ok(owners.every(({ parts }) => parts.live.requests.length === 0 && parts[detail].messages.length)));
  for (const { parts } of owners) {
    const messages = parts[detail].messages;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].receipt, true);
    assert.equal(messages[0].answer.requestId, groupId);
    assert.equal(messages[0].text, `Accepted 2 responses\nWrite report: ${receipt.decisions[0]}\nWhich?: Answered`);
  }
});
