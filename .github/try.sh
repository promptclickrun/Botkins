# What the shipped runtime sends through its client, and what it says without a network. Every token here is made up, the
# home is empty, and only addresses are printed, never a header.
cat > "$RUNNER_TEMP/probe.mjs" <<'JS'
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [runtime, sign, routed] = process.argv.slice(2);
// Shaped like a fine-grained token, and nobody's: all zeros.
const made = "github_pat_" + "0".repeat(22) + "_" + "0".repeat(59);
const home = mkdtempSync(join(tmpdir(), "probe-"));
mkdirSync(join(home, "copilot"));
const env = { PATH: "/usr/bin:/bin", HOME: home, COPILOT_HOME: join(home, "copilot") };
const args = ["--headless", "--no-auto-update", "--stdio"];
if (sign === "token") {
  env.COPILOT_SDK_AUTH_TOKEN = made;
  args.push("--auth-token-env", "COPILOT_SDK_AUTH_TOKEN", "--no-auto-login");
}
if (sign === "saved") {
  const user = { host: "https://github.com", login: "made-up" };
  writeFileSync(join(home, "copilot", "config.json"), JSON.stringify({ lastLoggedInUser: user, loggedInUsers: [user], storeTokenPlaintext: true, copilotTokens: { "https://github.com:made-up": made } }));
}
const trace = join(home, "trace");
const child = spawn("/usr/bin/strace", ["-f", "-qq", "-e", "trace=connect", "-o", trace, runtime, ...args], { env, cwd: home, stdio: ["pipe", "pipe", "pipe"] });
let errors = "";
child.stderr.on("data", (chunk) => (errors += chunk));
const say = (...words) => console.log("PROBE", sign, routed, ...words);
const send = (message) => {
  const body = JSON.stringify(message);
  child.stdin.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
};
const waiting = new Map();
let next = 0;
const call = (method, params) =>
  new Promise((done) => {
    const id = ++next;
    const timer = setTimeout(() => done({ timeout: true }), 30000);
    waiting.set(id, (reply) => (clearTimeout(timer), done(reply)));
    send({ jsonrpc: "2.0", id, method, ...(params && { params }) });
  });
let buffered = Buffer.alloc(0);
child.stdout.on("data", (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  for (;;) {
    const head = buffered.indexOf("\r\n\r\n");
    if (head < 0) return;
    const length = Number(/content-length:\s*(\d+)/i.exec(buffered.subarray(0, head).toString())?.[1] ?? 0);
    if (buffered.length < head + 4 + length) return;
    const message = JSON.parse(buffered.subarray(head + 4, head + 4 + length).toString());
    buffered = buffered.subarray(head + 4 + length);
    if (!message.method) {
      waiting.get(message.id)?.(message.error ? { error: message.error.message } : { result: message.result });
      continue;
    }
    if (message.method === "llmInference.httpRequestStart") {
      const { requestId, url, method } = message.params;
      say("THROUGH THE CLIENT", method, url.split("?")[0]);
      send({ jsonrpc: "2.0", id: message.id, result: {} });
      send({ jsonrpc: "2.0", id: ++next, method: "llmInference.httpResponseStart", params: { requestId, status: 401, headers: {} } });
      send({ jsonrpc: "2.0", id: ++next, method: "llmInference.httpResponseChunk", params: { requestId, data: "", end: true } });
    } else if (message.id !== undefined) send({ jsonrpc: "2.0", id: message.id, result: {} });
  }
});
say("connect", JSON.stringify((await call("connect", { supportedTaskKinds: ["agent", "client", "shell"] })).result ?? "failed"));
if (routed === "routed") say("setProvider", JSON.stringify(await call("llmInference.setProvider", {})));
const shown = (reply) => JSON.stringify(reply.result ? { ...reply.result, login: reply.result.login && "(a name)" } : reply).slice(0, 300);
let counted = 0;
/** How many connections to port 443 or 53 were tried since the last time this was asked. */
const tries = () => {
  const now = readFileSync(trace, "utf8").split("\n").filter((line) => /sin6?_port=htons\((443|53)\)/.test(line)).length;
  const since = now - counted;
  counted = now;
  return since;
};
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
await wait(3000);
say("tries by itself after its start:", tries());
const ask = async (words, method, params) => say(words, shown(await call(method, params)), "| tries:", tries());
await ask("auth.getStatus", "auth.getStatus");
await ask("auth.getStatus at once again", "auth.getStatus");
await wait(70000);
say("tries by itself in 70 s:", tries());
await ask("auth.getStatus 70 s later", "auth.getStatus");
const made_session = await call("session.create", {});
say("session.create", shown(made_session), "| tries:", tries());
if (made_session.result?.sessionId) {
  await ask("session.send", "session.send", { sessionId: made_session.result.sessionId, prompt: "." });
  await wait(3000);
  say("tries after the send:", tries());
}
child.kill("SIGKILL");
process.exit(0);
JS
runtime="$(cd ../desktop && pwd)/node_modules/@microsoft/copilot-sdk-linux-x64/prebuilds/linux-x64/copilot-runtime"
"$runtime" --version
which strace || sudo apt-get install -y strace > /dev/null
for sign in token saved; do
  echo "=== with a network: $sign"
  timeout 240 node "$RUNNER_TEMP/probe.mjs" "$runtime" "$sign" direct || true
  echo "=== without a network: $sign"
  sudo timeout 240 unshare --net "$(command -v node)" "$RUNNER_TEMP/probe.mjs" "$runtime" "$sign" direct || true
done
