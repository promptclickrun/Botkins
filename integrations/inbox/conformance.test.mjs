import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, after, test } from "node:test";
import { promisify } from "node:util";
import { createExternalPrincipals, ownerActor } from "../../desktop/desktop/external-agents/principals.mjs";
import { listenExternal } from "../../desktop/desktop/external-agents/transport.mjs";
import { createInboxService } from "../../desktop/desktop/external-inbox/service.mjs";
import { controlApi, dispatcher } from "../../desktop/desktop/terminal/control.mjs";
import { listenControl } from "../../desktop/desktop/terminal/socket.mjs";
import { Workspace } from "../../desktop/test/starter.mjs";
import { fakeClient } from "../../desktop/test/fake-copilot.mjs";
import { until } from "../../desktop/test/quiet-turns.mjs";

const run = promisify(execFile);
const root = mkdtempSync(join(tmpdir(), "inbox-kit-"));
const cert = join(root, "cert.pem");
const owner = ownerActor();
const pip = { mode: "selected", ids: ["pip"] };
const overrides = { bots: { view: pip, send: pip, receive: pip }, resources: { attachments: { mode: "all", actions: ["read", "write"] } } };
const bots = [{ id: "pip", name: "Pip" }, { id: "other", name: "Other" }];
const cli = join(root, "node_modules/.bin/botkins-inbox");
const python = join(root, "venv/bin/python");

before(async () => {
  await run("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", "key.pem", "-out", cert], { cwd: root });
  const { stdout } = await run("npm", ["pack", "--silent", "--pack-destination", root], { cwd: join(import.meta.dirname, "node") });
  await run("npm", ["install", "--offline", "--no-audit", "--no-fund", "--ignore-scripts", "./" + stdout.trim()], { cwd: root });
  cpSync(join(import.meta.dirname, "examples"), join(root, "examples"), { recursive: true });
  const tools = join(import.meta.dirname, "node/node_modules");
  await run(join(tools, ".bin/tsc"), ["--strict", "--noEmit", "--module", "nodenext", "--types", "node", "--typeRoots", join(tools, "@types"), "examples/poll.mts"], { cwd: root });
  cpSync(join(import.meta.dirname, "python"), join(root, "python"), { recursive: true });
  await run("python3", ["-m", "pip", "wheel", "--no-index", "--no-deps", "--no-build-isolation", "./python"], { cwd: root });
  await run("python3", ["-m", "venv", "--without-pip", "venv"], { cwd: root });
  const wheel = readdirSync(root).find(name => name.endsWith(".whl"));
  await run("python3", ["-m", "pip", "--python", python, "install", "--no-index", "--no-deps", wheel], { cwd: root });
});
after(() => rmSync(root, { recursive: true, force: true }));

// The proxy terminates TLS and can lose a response *after* SQLite has committed.
async function fixture(t, provider) {
  const dataDir = mkdtempSync(join(root, "host-"));
  let principals, service, listener, ws;
  let clock = Date.now();
  async function start() {
    if (provider) {
      ws = new Workspace(dataDir, provider, () => {});
      ({ principals, service } = ws.inbox);
      listener = await listenExternal(ws, 0, undefined, []);
      ws.resumeActive();
      return;
    }
    principals = createExternalPrincipals({ dataDir });
    service = createInboxService({ dataDir, principals, botName: id => bots.find(b => b.id === id)?.name, now: () => clock });
    listener = await listenExternal({ dir: dataDir, inbox: { principals, service }, state: { bots } }, 0, undefined, []);
  }
  async function stop() {
    await listener.close();
    if (ws) return ws.close();
    service.close();
    principals.close();
  }
  await start();
  const calls = [];
  const faults = [];
  const proxy = createServer({ cert: readFileSync(cert), key: readFileSync(join(root, "key.pem")) }, (req, res) => {
    calls.push(req.url);
    const fault = faults[0]?.path === req.url ? faults.shift() : null;
    if (fault?.status) {
      res.writeHead(fault.status, fault.headers);
      return res.end(JSON.stringify(fault.body));
    }
    const upstream = request({ hostname: "127.0.0.1", port: listener.port, path: req.url, method: req.method, headers: req.headers }, reply => {
      if (fault?.drop) { reply.resume(); reply.on("end", () => res.destroy()); return; }
      res.writeHead(reply.statusCode, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(async () => { proxy.close(); proxy.closeAllConnections(); await stop(); });
  const origin = `https://127.0.0.1:${proxy.address().port}`;
  function client() {
    const home = mkdtempSync(join(root, "client-"));
    const env = { PATH: process.env.PATH, HOME: home, NODE_EXTRA_CA_CERTS: cert, SSL_CERT_FILE: cert };
    async function execute(file, args, input, expectedError) {
      const result = await new Promise(resolve => {
        const proc = execFile(file, args, { cwd: root, env, timeout: 15000 }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
        proc.stdin.end(typeof input === "string" ? input : JSON.stringify(input));
      });
      assert.ok(!/bkx1\.|bkinv1_/.test(result.stdout + result.stderr), "a secret reached client output");
      if (expectedError) {
        assert.equal(result.stdout, "");
        assert.equal(result.error?.code, 1);
        const { error } = JSON.parse(result.stderr);
        assert.equal(error.code, expectedError);
        return error;
      }
      assert.equal(result.stderr, "");
      assert.ifError(result.error);
      return result.stdout;
    }
    const command = async (args, input, error) => {
      const out = await execute(cli, [...args, "--json"], input, error);
      return error || !out ? out : JSON.parse(out);
    };
    const connect = (name = "Gus") => command(["connect", origin, name], principals.createInvitation({ overrides }, owner).code);
    return { home, command, connect, execute };
  }
  function send(principalId, text = "@Gus check this") {
    const origin = { chatId: randomUUID(), turnId: randomUUID(), unattended: true };
    return { origin, ...service.host.send({ principalId, botId: "pip", origin }, {
      version: 1, type: "request", idempotencyKey: randomUUID(), text,
    }) };
  }
  return { origin, client, calls, faults, send, get ws() { return ws; }, get principals() { return principals; }, get host() { return service.host; },
    advance(ms) { clock += ms; }, async restart() { await stop(); await start(); } };
}

test("packaged clients resume two native mentions in their own chats after restart with no idle wakes", async t => {
  const fake = fakeClient();
  const f = await fixture(t, fake.client);
  const c = f.client();
  const { principalId } = await c.connect();
  const chats = [f.ws.createChat("pip"), f.ws.createChat("pip")];
  await Promise.all(chats.map((id, i) => f.ws.submit(id, `@external:Gus check ${i}`)));
  const pending = chats.map(id => f.ws.state.runs.find(r => r.chatId === id));
  assert.equal(fake.log.sent.length, 0);
  await f.restart();
  f.faults.push({ path: "/v1/inbox/mutate", drop: true });
  await c.execute(process.execPath, ["examples/poll.mts", "pip"]);
  await until(() => f.ws.state.runs.filter(r => r.inbox && r.status === "Completed").length === 2);
  await f.restart();
  assert.equal(await c.execute(python, ["-I", "examples/poll.py", "pip"]), "");
  assert.equal(await c.command(["poll", "pip"]), "");
  for (const parent of pending) {
    const replies = f.ws.state.runs.filter(r => r.childOf === parent.id);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].chatId, parent.chatId);
    assert.equal(replies[0].inbox.requestId, parent.teamwork[0].id);
    assert.equal(replies[0].inbox.principalId, principalId);
  }
  assert.deepEqual(f.host.waitingTurns(), []);
  assert.equal(fake.log.sent.length, 2);
});

test("fresh CLI discovers HTTPS, enrolls once and observes current grants without an owner profile", async t => {
  const f = await fixture(t);
  const c = f.client();
  assert.ok((await c.command(["--help"])).usage.some(line => line.startsWith("connect")));
  const { principalId } = await c.connect();
  assert.deepEqual(f.calls, ["/.well-known/botkins-external", "/v1/enroll"]);
  const dir = join(c.home, ".botkins-inbox");
  const file = join(dir, "credential.json");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(await c.command(["bots"]), { bots: [bots[0]] });
  await c.command(["list", "other"], undefined, "FORBIDDEN");
  await c.command(["send", "other"], { text: "@Other test", idempotencyKey: randomUUID() }, "FORBIDDEN");
  chmodSync(file, 0o644);
  await c.command(["bots"], undefined, "UNSAFE_STORAGE");
  chmodSync(file, 0o600);
  f.principals.revokePrincipal(principalId, owner);
  assert.equal((await c.command(["poll", "pip"], undefined, "UNAUTHENTICATED")).retryable, false);
});

test("discovery and enrollment reject redirects, incompatible hosts and ambiguous retries", async t => {
  const f = await fixture(t);
  const c = f.client();
  const { code } = f.principals.createInvitation({ overrides }, owner);
  const connect = ["connect", f.origin, "Gus"];
  await c.command(["connect", f.origin.replace("https:", "http:"), "Gus"], code, "INVALID_ORIGIN");
  const path = "/.well-known/botkins-external";
  f.faults.push({ path, status: 200, body: { version: 2 } },
    { path, status: 200, body: { version: 1, enroll: "//other.example/v1/enroll", inbox: "/v1/inbox" } },
    { path: "/v1/enroll", status: 307, headers: { location: "/unexpected" } },
    { path: "/v1/enroll", drop: true });
  await c.command(connect, code, "UNSUPPORTED_VERSION");
  await c.command(connect, code, "INVALID_RESPONSE");
  await c.command(connect, code, "REDIRECT_REFUSED");
  await c.command(connect, code, "ENROLLMENT_UNCERTAIN");
  assert.deepEqual(f.calls, [path, path, path, "/v1/enroll", path, "/v1/enroll"]);
  await c.command(connect, code, "INVITATION_CLOSED");
});

for (const language of ["TypeScript", "Python"]) {
  test(`${language} example enrolls independently, resumes two threads and replies once across a dropped response`, async t => {
    const f = await fixture(t);
    const c = f.client();
    const poll = (args = [], code) => language === "Python"
      ? c.execute(python, ["-I", "examples/poll.py", "pip", ...args], code)
      : c.execute(process.execPath, ["examples/poll.mts", "pip", ...args], code);
    const { code } = f.principals.createInvitation({ overrides }, owner);
    assert.equal(await poll([f.origin, "Gus"], code), "");
    const [{ id }] = f.principals.listPrincipals();
    const jobs = [f.send(id), f.send(id)];
    await f.restart();
    const path = "/v1/inbox/mutate";
    f.faults.push({ path, drop: true }, { path }, { path }, { path, drop: true });
    const output = (await poll()).trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(output.map(r => r.requestId), jobs.map(r => r.requestId));
    await f.restart();
    assert.equal(await poll(), "");
    assert.equal(await c.command(["poll", "pip"]), "");
    const pending = f.host.pending();
    assert.equal(pending.length, 2);
    for (const job of jobs) {
      const result = pending.find(p => p.event.requestId === job.requestId);
      assert.deepEqual(result.origin, job.origin);
      assert.equal(result.event.message.replyTo, job.requestMessageId);
      assert.equal(result.event.message.text, "@Pip Test request received.");
      const { events } = await c.command(["thread", "pip", job.threadId]);
      assert.deepEqual(events.map(e => e.type), ["request", "claim", "acknowledge", "complete"]);
    }
  });
}

test("failed callbacks leave the page for another SDK; sensitive message fragments do not block replay", async t => {
  const f = await fixture(t);
  const c = f.client();
  const { principalId } = await c.connect();
  const { code } = f.principals.createInvitation({}, owner);
  const job = f.send(principalId, `@Gus private ${code}`);
  const js = `import { Inbox } from '@botkins/inbox';
    await Inbox.open().poll('pip', () => { throw new Error('worker stopped'); })
      .catch(e => console.log(e.message));`;
  assert.equal(await c.execute(process.execPath, ["--input-type=module", "-e", js]), "worker stopped\n");
  const py = `from botkins_inbox import Inbox
def stop(batch):
    print(batch['events'][0]['eventId'])
    raise RuntimeError('worker stopped')
try:
    Inbox.open().poll('pip', stop)
except RuntimeError:
    pass`;
  assert.equal(await c.execute(python, ["-I", "-c", py]), job.eventId + "\n");
  const { events } = await c.command(["poll", "pip"]);
  assert.equal(events[0].message.text, "@Gus private [redacted]");
  assert.equal(events[0].eventId, job.eventId);
  assert.deepEqual((await c.command(["poll", "pip"])).events, []);
});

for (const callback of ["worker", "wrapper"]) {
  test(`Python rejects the awaitable from a ${callback} and replays the page exactly once`, async t => {
    const f = await fixture(t);
    const c = f.client();
    const { principalId } = await c.connect();
    const job = f.send(principalId);
    const script = `import json, sys, warnings
from botkins_inbox import Inbox, InboxError
class Worker:
    async def __call__(self, batch):
        raise AssertionError('async delivery must not run')
worker = Worker()
def wrapper(batch):
    return worker(batch)
def poll(deliver):
    Inbox.open().poll('pip', deliver, thread_id=sys.argv[1])
code = None
with warnings.catch_warnings(record=True) as caught:
    warnings.simplefilter('always', RuntimeWarning)
    try:
        poll(${callback})
    except InboxError as error:
        code = error.code
def replay():
    events = []
    poll(lambda batch: events.extend(e['eventId'] for e in batch['events']))
    return events
print(json.dumps([code, replay(), replay(), len(caught)]))`;
    const result = await c.execute(python, ["-I", "-c", script, job.threadId]);
    assert.deepEqual(JSON.parse(result), ["SYNCHRONOUS_CALLBACK_REQUIRED", [job.eventId], [], 0]);
  });
}

test("Python attachment and send receipts interoperate with CLI and follow grant changes", async t => {
  const f = await fixture(t);
  const c = f.client();
  const { principalId } = await c.connect();
  const runPython = async source => JSON.parse(await c.execute(python, ["-I", "-c", `import json, uuid
from botkins_inbox import Inbox, InboxError
client = Inbox.open()
${source}`]));
  const job = await runPython(`meta = client.upload('pip', 'AAE=')
file = dict(meta, name='a.dat', mediaType='application/octet-stream')
job = client.send('pip', dict(idempotencyKey=str(uuid.uuid4()), text='@Pip read', attachments=[file]))
assert client.download('pip', job['eventId'], job['attachmentIds'][0])['base64'] == 'AAE='
assert client.thread('pip', job['threadId'])['events'][0]['requestId'] == job['requestId']
print(json.dumps(job))`);
  assert.equal((await c.command(["download", "pip", job.eventId, job.attachmentIds[0]])).base64, "AAE=");
  f.principals.setPrincipalOverrides(principalId, { bots: overrides.bots }, owner);
  await c.command(["download", "pip", job.eventId, job.attachmentIds[0]], undefined, "FORBIDDEN");
  assert.equal(await runPython(`job = client.list('pip')['events'][0]
client.cancel('pip', dict(requestId=job['requestId'], idempotencyKey=str(uuid.uuid4())))
print(json.dumps(client.read('pip', job['requestId'])['state']))`), "cancelled");
  f.principals.revokePrincipal(principalId, owner);
  assert.deepEqual(await runPython(`try:
    client.bots()
except InboxError as error:
    print(json.dumps([error.code, error.retryable]))`), ["UNAUTHENTICATED", false]);
});

test("CLI checks idle silently, drains pages, replays retained events once and finds expired work", async t => {
  const f = await fixture(t);
  const c = f.client();
  const { principalId } = await c.connect();
  const { manual, schedule } = await c.command(["guide", "pip", "--minutes", "10"]);
  assert.match(manual, /botkins-inbox poll pip --json/);
  assert.match(schedule, /every 10 minutes/);
  await c.command(["guide", "pip", "--minutes", "4"], undefined, "USAGE");
  assert.match((await c.command(["guide", "pip", "--minutes", "60"])).schedule, /every 60 minutes/);
  await c.command(["guide", "pip", "--minutes", "61"], undefined, "USAGE");
  const poll = ["poll", "pip"];
  assert.equal(await c.command(poll), "");
  const first = f.send(principalId);
  const second = f.send(principalId);
  const { cursor, hasMore } = await c.command(["list", "pip", "--limit", "1"]);
  assert.ok(hasMore);
  assert.equal((await c.command(["list", "pip", "--cursor", cursor])).events[0].eventId, second.eventId);
  const lines = (await c.execute(cli, [...poll, "--limit", "1"])).trim().split("\n").map(s => JSON.parse(s));
  assert.deepEqual(lines.flatMap(l => l.events.map(e => e.eventId)), [first.eventId, second.eventId]);
  assert.equal((await c.command([...poll, "--thread", second.threadId])).events[0].eventId, second.eventId);
  const active = { requestId: second.requestId, leaseMs: 1000, idempotencyKey: randomUUID() };
  const claim = await c.command(["claim", "pip"], active);
  await c.command(["claim", "pip"], { ...active, idempotencyKey: randomUUID() }, "CLAIMED");
  f.host.removeChats([first.origin.chatId]);
  await f.restart();
  assert.equal(await c.command(poll), "");
  f.advance(1001);
  const { requests, events } = await c.command(poll);
  assert.deepEqual(events, []);
  assert.deepEqual(requests.map(r => r.requestId), [second.requestId]);
  await c.command(["acknowledge", "pip"], { requestId: second.requestId, leaseId: claim.leaseId, idempotencyKey: randomUUID() }, "STALE_LEASE");
});

test("CLI bounds retries, recovers a committed send, scopes attachments and cancels without recreation", async t => {
  const f = await fixture(t);
  const c = f.client();
  await c.connect();
  const base64 = Buffer.from([0, 127, 255, 0]).toString("base64");
  const file = { ...await c.command(["upload", "pip"], { base64 }), name: "test.bin", mediaType: "application/octet-stream" };
  const fields = { idempotencyKey: randomUUID(), text: "@Pip take this", attachments: [file] };
  const path = "/v1/inbox/mutate";
  f.faults.push({ path, drop: true }, { path, status: 503 }, { path, drop: true });
  assert.equal((await c.command(["send", "pip"], fields, "UNAVAILABLE")).retryable, true);
  assert.equal(f.calls.filter(p => p === path).length, 3);
  await f.restart();
  const job = await c.command(["send", "pip"], fields);
  await c.command(["send", "pip"], { ...fields, text: "@Pip changed" }, "IDEMPOTENCY_CONFLICT");
  const download = ["download", "pip", job.eventId, job.attachmentIds[0]];
  assert.equal((await c.command(download)).base64, base64);
  const other = f.client();
  await other.connect("Other client");
  await other.command(download, undefined, "NOT_FOUND");
  await c.command(["cancel", "pip"], { requestId: job.requestId, idempotencyKey: randomUUID() });
  await f.restart();
  assert.deepEqual(await c.command(["send", "pip"], fields), job);
  assert.equal((await c.command(["read", "pip", job.requestId])).state, "cancelled");
  assert.deepEqual((await c.command(["list", "pip"])).events.map(e => e.type), ["request", "cancel"]);
});

test("legacy Muse launcher keeps its identity while the adopted principal uses only scoped HTTPS", async t => {
  const f = await fixture(t);
  const c = f.client();
  const dataDir = join(c.home, "data");
  const socket = join(root, "legacy.sock");
  const api = controlApi({ paths: { root: c.home, dataDir }, runtime: { workspace: {}, handlers: {}, phone: {}, providers: {} } });
  t.after(await listenControl(socket, dispatcher(api)));
  const install = join(c.home, ".local/share/botkins-terminal");
  mkdirSync(install, { recursive: true });
  symlinkSync(join(import.meta.dirname, "../../desktop"), join(install, "current"));
  async function legacy(...args) {
    const { stdout } = await run("sh", [join(import.meta.dirname, "../muse/scripts/botkins-stable"), "identity", ...args, "--json"], {
      env: { PATH: process.env.PATH, HOME: c.home, BOTKINS_SOCKET: socket, BOTKINS_DATA_DIR: c.home },
    });
    return JSON.parse(stdout).identity;
  }
  const identity = await legacy("set", "Gus", "--source", "Muse");
  const issued = f.principals.adoptLegacyIdentity(identity, { overrides }, owner);
  const { principalId } = await c.command(["import", f.origin], issued);
  assert.equal(principalId, identity.agentId);
  assert.deepEqual(await legacy(), identity);
  const { requestId } = f.send(principalId);
  const change = (name, fields = {}) => c.command([name, "pip"], { requestId, idempotencyKey: randomUUID(), ...fields });
  const { leaseId } = await change("claim");
  await change("acknowledge", { leaseId });
  await change("progress", { leaseId, text: "@Pip checking" });
  await change("reply", { leaseId, text: "@Pip first" });
  await change("complete", { leaseId, text: "@Pip last" });
  assert.deepEqual(f.host.pending().map(p => [p.event.sender.id, p.event.type]), [[principalId, "reply"], [principalId, "complete"]]);
  await c.command(["list", "other"], undefined, "FORBIDDEN");
});
