// Saved logins in what a tool prints: Credentials.secretsToHide() feeds the workspace's one scrub
// (Workspace.activeSecrets). Every value here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordActivity } from "../desktop/activity.mjs";
import { Credentials } from "../desktop/link/credentials.mjs";
import { scrubText } from "../desktop/providers/botkins/gate.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-saved-login-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(join(dir, "ws"), fakeClient().client, () => {});
  t.after(() => ws.sqlite?.close());
  const linkDir = join(dir, "link");
  const store = () => new Credentials({ dir: linkDir, searchPath: [] });
  const use = (credentials) => ((ws.secureInputs.credentials = () => credentials), credentials);
  return { ws, linkDir, store, use };
}
/** Counts the log's warnings while `run` runs. */
async function warnings(t, run) {
  const seen = [];
  const mock = t.mock.method(console, "warn", (...args) => seen.push(args.join(" ")));
  try {
    await run();
  } finally {
    mock.mock.restore();
  }
  return seen;
}

test("each kind of saved login is hidden in tool output, as printed, in JSON and encoded", async (t) => {
  const { ws, store, use } = setup(t);
  const saved = use(store());
  const seed = "JBSWY3DPEHPK3PXPJBSWY3DP";
  await saved.save({ name: "Site", kind: "login", value: 'made"Up-Pass-19', totpSecret: "otpauth://totp/Example?secret=" + seed });
  await saved.save({ name: "Key", kind: "api-key", value: "Bearer made-up-key-5521\n" });
  await saved.save({ name: "Card", kind: "payment-card", fields: { number: "4242424242424242", cvv: "907" } });
  await saved.save({ name: "Licence", kind: "id-card", fields: { number: "K1234567", documentNumber: "DOC-99812" } });
  for (const text of ['made"Up-Pass-19', JSON.stringify({ p: 'made"Up-Pass-19' }), encodeURIComponent('made"Up-Pass-19'), Buffer.from('made"Up-Pass-19').toString("base64"),
    seed, "made-up-key-5521", "4242424242424242", "4242 4242 4242 4242", "4242-4242-4242-4242", "K1234567", "DOC-99812"]) {
    const out = ws.scrubOutput("before " + text + " after");
    assert.match(out, /^before .*•••.* after$/, text);
    assert.ok(!out.includes(text), text);
  }
  // A CVV is three digits: hiding it would blank out ordinary numbers.
  assert.equal(ws.scrubOutput("907 files"), "907 files");

  // What the chat, the phone and the window are sent of the step.
  const run = { id: "run-1", chatId: "chat-1", status: "Working", steps: [] };
  const scrubbed = { scrubText: (text) => ws.scrubOutput(text) };
  recordActivity(run, { type: "tool.execution_start", data: { toolCallId: "c1", toolName: "bash", arguments: { command: "echo made-up-key-5521" } } }, () => {}, scrubbed);
  recordActivity(run, { type: "tool.execution_complete", data: { toolCallId: "c1", success: true, result: { content: "made-up-key-5521" } } }, () => {}, scrubbed);
  assert.equal(JSON.stringify(run).includes("made-up-key-5521"), false);
});

test("a login saved, changed or removed takes effect on the next output", async (t) => {
  const { ws, store, use } = setup(t);
  const saved = use(store());
  assert.equal(ws.scrubOutput("first-Value-1"), "first-Value-1");
  const id = await saved.save({ name: "Site", kind: "login", value: "first-Value-1" });
  assert.equal(ws.scrubOutput("first-Value-1"), "•••");
  assert.equal(ws.activeSecrets(), ws.activeSecrets(), "nothing is opened again until something changes");
  await saved.save({ id, name: "Site", kind: "login", value: "second-Value-2" });
  assert.equal(ws.scrubOutput("second-Value-2"), "•••");
  saved.remove(id);
  assert.equal(ws.scrubOutput("second-Value-2"), "second-Value-2");
});

test("a value that ordinary text holds too is left alone", async (t) => {
  const { ws, store, use } = setup(t);
  const saved = use(store());
  for (const value of ["abc1!", "sunshine", "Password", "ADMIN", "development", "1234567", "--------"]) await saved.save({ name: value, kind: "login", value });
  const text = "sunshine Password ADMIN development 1234567 -------- abc1!";
  assert.equal(ws.scrubOutput(text), text);
  await saved.save({ name: "Mixed", kind: "login", value: "sunshine7" });
  assert.equal(ws.scrubOutput("sunshine7 and sunshine"), "••• and sunshine");
});

test("with no saved logins the scrub list is what it was, and nothing is logged", async (t) => {
  const { ws, store, use } = setup(t);
  const said = await warnings(t, () => {
    ws.secureInputs.credentials = () => null; // before the link is made
    const before = [...ws.activeSecrets()];
    use(store());
    assert.deepEqual(ws.activeSecrets(), before);
    assert.equal(ws.scrubOutput("plain output 12345678"), "plain output 12345678");
  });
  assert.deepEqual(said, []);
});

test("a locked, damaged or failing store never stops output: what is known is hidden, and one line is logged", async (t) => {
  const { ws, linkDir, store, use } = setup(t);
  ws.integrations.saveServer({ name: "srv", type: "http", url: "https://tools.example/mcp", headers: { Authorization: "Bearer made-up-tool-key-88" } });
  const good = store();
  await good.save({ name: "One", kind: "login", value: "made-up-One-1" });
  await good.save({ name: "Two", kind: "login", value: "made-up-Two-2" });
  const file = join(linkDir, "credentials.json");
  const body = JSON.parse(readFileSync(file, "utf8"));
  const check = async (credentials, one) => {
    const said = await warnings(t, () => {
      use(credentials);
      for (let i = 0; i < 3; i++) {
        assert.equal(ws.scrubOutput("made-up-One-1 made-up-tool-key-88 ok"), one + " ••• ok");
        assert.equal(scrubText({ spec: { scrubSecrets: () => ws.activeSecrets() } }, "made-up-tool-key-88 ok"), "••• ok", "the model still gets the output");
      }
    });
    assert.equal(said.length, 1);
    assert.doesNotMatch(said[0], /made-up/);
    use(null);
    ws.scrubOutput("made-up"); // readable again: a later failure is said again
  };
  // One entry that can't be opened: the others are still hidden.
  writeFileSync(file, JSON.stringify({ ...body, entries: [body.entries[0], { ...body.entries[1], secret: body.entries[0].secret }] }));
  await check(store(), "•••");
  // A keychain that doesn't answer, then a file that isn't a vault.
  writeFileSync(file, JSON.stringify({ ...body, wrapped: true }));
  await check(store(), "made-up-One-1");
  writeFileSync(file, "not a vault");
  await check(store(), "made-up-One-1");
  await check({ secretsToHide: () => { throw new Error("made-up failure"); } }, "made-up-One-1");
});

test("a password manager's value is hidden once it was used, without asking the manager for more or writing it down", async (t) => {
  const { ws, linkDir, store, use } = setup(t);
  mkdirSync(linkDir, { recursive: true });
  const saved = use(store());
  const reads = [];
  const values = { password: "made-up-Manager-1", other: "made-up-Manager-2", totp: "otpauth://totp/Example?secret=JBSWY3DPEHPK3PXPJBSWY3DP" };
  saved.drivers.set("bitwarden", {
    id: "bitwarden",
    name: "Bitwarden",
    status: async () => ({ id: "bitwarden", name: "Bitwarden", state: "ready" }),
    vaults: async () => [{ id: "v", name: "Vault" }],
    items: async () => [],
    item: async () => ({ id: "i", title: "Item", fields: Object.keys(values).map((id) => ({ id, label: id, secret: true })) }),
    read: async ({ fieldId, totp }) => (reads.push(fieldId), totp ? values.totp : values[fieldId]),
  });
  const id = await saved.link({ manager: "bitwarden", vaultId: "v", itemId: "i", fieldId: "password", name: "Linked", kind: "login" });
  const other = await saved.link({ manager: "bitwarden", vaultId: "v", itemId: "i", fieldId: "other", name: "Unused", kind: "login" });
  ws.scrubOutput("anything");
  assert.deepEqual(reads, [], "building the list reads nothing from a manager");
  assert.equal(await saved.read(id), values.password);
  await saved.readTotp(id);
  assert.equal(ws.scrubOutput("made-up-Manager-1 JBSWY3DPEHPK3PXPJBSWY3DP"), "••• •••");
  assert.equal(ws.scrubOutput("made-up-Manager-2"), "made-up-Manager-2");
  assert.equal(await saved.readField(other, "value"), values.other);
  assert.equal(ws.scrubOutput("made-up-Manager-2"), "•••");
  for (const name of readdirSync(linkDir)) assert.doesNotMatch(readFileSync(join(linkDir, name), "utf8"), /made-up-Manager/);
});
