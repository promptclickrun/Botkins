// The JavaScript host in plain Node, on a folder of its own: what the Rust host is compared with.
//
//   node js-host.mjs <folder>
//
// It prints one line of JSON when it listens ({ port, url }), answers `pair` on its standard input
// with a new pairing link, and stops when its input ends. Nothing of the person's is read: it is a
// trial run (desktop/runtime.mjs), with a home folder inside its own.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { format } from "node:util";

const root = resolve(process.argv[2]);
// Node for Windows under Wine can't use the pipes a program of this computer hands it: the harness is then talked to on
// this port of 127.0.0.1, and the host's notes go to a file.
const port = Number(process.env.BOTKINS_TEST_CONTROL);
const control = port ? await new Promise((done, fail) => { const socket = connect(port, "127.0.0.1", () => done(socket)); socket.once("error", fail); }) : undefined;
// The host's own notes go to standard error: standard output is this program's answers.
if (control) console.log = console.info = console.warn = console.error = console.debug = (...said) => appendFileSync(join(root, "js-host.log"), format(...said) + "\n");
else console.log = console.info = console.error;
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.BOTKINS_PROVIDERS ??= "openrouter,foundry,openai-api,botkins";
process.env.BOTKINS_FOLDERS_HOME ??= home;

// The host of this checkout, or of another version of the app.
const other = process.env.BOTKINS_TEST_DESKTOP;
const desktop = other ? pathToFileURL(resolve(other) + "/") : new URL("../../../desktop/", import.meta.url);
// The service that knows the owner's computers, where a test has a stand-in for it.
const PROFILES = process.env.BOTKINS_PROFILE_ORIGIN;
const real = globalThis.fetch;
if (PROFILES) globalThis.fetch = (url, options) => real(typeof url === "string" ? url.replace("https://profile.botkins.app", PROFILES) : url, options);
const { createRuntime } = await import(new URL("desktop/runtime.mjs", desktop));
const { headlessHost } = await import(new URL("desktop/host/headless.mjs", desktop));
const version = JSON.parse(readFileSync(new URL("package.json", desktop))).version;

const say = (line) => (control ?? process.stdout).write(JSON.stringify(line) + "\n");
// As the Rust host takes it: a relay that is this server's own, which even a trial run reaches.
const relay = process.env.BOTKINS_RELAY_URL;
const runtime = await createRuntime({
  host: headlessHost({ version }),
  dataDir: join(root, "data"),
  trial: true,
  link: { port: 0, announce: false, ...(relay && { relayOwn: true }) },
});
await runtime.listening;
await runtime.begin?.();
await runtime.link.setEnabled(true);
if (relay) runtime.link.setRelay({ enabled: true, url: relay });
let profile;
if (PROFILES) {
  // As the terminal host puts it together (desktop/terminal/serve.mjs).
  const load = (path) => import(new URL("desktop/" + path, desktop));
  const [lib, { RemoteHosts }, { ProfileManager }, { installTeamworkPeers }] = await Promise.all(["remote/link-client.mjs", "remotehosts.mjs", "profile.mjs", "teamwork-peers.mjs"].map(load));
  const device = { name: "Terminal host", platform: process.platform, kind: "terminal" };
  const shared = { protect: runtime.secretStore, lib, fetch: globalThis.fetch, device, changed() {}, log: console.error };
  const remote = new RemoteHosts({ ...shared, file: join(root, "data", "remote-hosts.json") });
  profile = new ProfileManager({ ...shared, file: join(root, "data", "profile.json"), local: () => runtime.link, remote: () => remote, workspace: () => true });
  installTeamworkPeers(runtime, profile, remote.transport());
}
// The listener outside agents reach: a trial run opens none by itself, so it is opened here as the host does.
if (process.env.BOTKINS_EXTERNAL_PORT) {
  const { listenExternal } = await import(new URL("desktop/external-agents/transport.mjs", desktop));
  await listenExternal(runtime.workspace, Number(process.env.BOTKINS_EXTERNAL_PORT));
}
say({ port: runtime.link.port, url: runtime.link.startPairing().url });

for await (const line of createInterface({ input: control ?? process.stdin })) {
  // `{ $bytes }` stands for bytes, which the window passes as they are and JSON has no word for.
  const ask = JSON.parse(line, (_, value) => (typeof value?.$bytes === "string" ? Buffer.from(value.$bytes, "base64") : value));
  try {
    if (ask.do === "pair") say({ id: ask.id, value: { port: runtime.link.port, url: runtime.link.startPairing().url } });
    // The desktop window's own calls, which no phone may make.
    else if (ask.do === "call") say({ id: ask.id, value: (await runtime.handlers[ask.method](...ask.args)) ?? null });
    else if (ask.do === "profile") say({ id: ask.id, value: (await profile[ask.method](...ask.args)) ?? null });
    else if (ask.do === "handlers") say({ id: ask.id, value: Object.keys(runtime.handlers).sort() });
    else throw new Error("Unknown request: " + ask.do);
  } catch (error) {
    say({ id: ask.id, error: { message: error?.message ?? String(error), code: error?.code } });
  }
}
await runtime.stop();
process.exit(0);
