// A stand-in for GitHub's Copilot runtime (`copilot --headless --stdio`), for tests of a whole host. It talks the same
// framed JSON-RPC, keeps who is signed in in a file of its folder, and answers a lent request with a made-up header.
//
// In its folder: settings.json { modelUrl, startMs, lendMs } · account.json { login } · approve (a login: GitHub said yes) ·
// hold (lent requests wait while it is there) · broken (it ends at once) · stubborn (it stays when its input closes) ·
// starts and events, which it writes.
const { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const VERSION = "1.0.999";

module.exports = (dir) => {
  if (process.argv.includes("--version")) {
    process.stdout.write("GitHub Copilot CLI " + VERSION + ".\n");
    return;
  }
  const read = (name, or) => {
    try {
      return JSON.parse(readFileSync(join(dir, name), "utf8"));
    } catch {
      return or;
    }
  };
  const settings = read("settings.json", {});
  const note = (words) => appendFileSync(join(dir, "events"), process.pid + " " + words + "\n");
  appendFileSync(join(dir, "starts"), process.pid + "\n");
  if (existsSync(join(dir, "broken"))) process.exit(3);

  const given = process.env.COPILOT_SDK_AUTH_TOKEN || process.argv.includes("--auth-token-env");
  // As the real one: the account is read at the start, and only this process's own sign-ins change it afterwards.
  let account = given ? { login: "token-user" } : read("account.json", null);
  const keep = (next) => {
    account = next;
    const home = process.env.COPILOT_HOME;
    if (next) writeFileSync(join(dir, "account.json"), JSON.stringify(next));
    else rmSync(join(dir, "account.json"), { force: true });
    if (!home) return;
    mkdirSync(home, { recursive: true });
    const user = next && { host: "https://github.com", login: next.login };
    writeFileSync(join(home, "config.json"), "// Written by the stand-in.\n" + JSON.stringify(next ? { lastLoggedInUser: user, loggedInUsers: [user] } : {}));
  };

  const send = (message) => {
    const body = JSON.stringify(message);
    process.stdout.write("Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body);
  };
  const answer = (id, result, ms = 0) => setTimeout(() => send({ jsonrpc: "2.0", id, result }), ms);
  const refuse = (id, message) => send({ jsonrpc: "2.0", id, error: { code: -32601, message } });
  const sessions = new Map();
  let lends = false;
  let sequence = 0;
  let asked = 1000;

  // The request a session makes of its model, signed as the account the session was opened with.
  const lend = (session) => {
    const who = sessions.get(session);
    if (existsSync(join(dir, "hold"))) return setTimeout(() => lend(session), 50);
    if (!who) return note("send without a sign-in");
    note("lend " + who);
    send({
      jsonrpc: "2.0",
      id: ++asked,
      method: "llmInference.httpRequestStart",
      params: {
        requestId: "r" + asked,
        sessionId: session,
        method: "POST",
        url: settings.modelUrl + "/chat/completions",
        transport: "http",
        headers: { Authorization: [["Bearer secret", "lent", who].join("-")], "Copilot-Integration-Id": ["stand-in"] },
      },
    });
  };

  const methods = {
    connect: (id) => answer(id, { protocolVersion: 4 }, settings.startMs ?? 0),
    "status.get": (id) => answer(id, { version: VERSION, protocolVersion: 4 }),
    "auth.getStatus": (id) => answer(id, account
      ? { isAuthenticated: true, login: account.login, authType: given ? "token" : "user", host: "https://github.com", copilotPlan: "individual" }
      : { isAuthenticated: false }),
    "models.list": (id) => account
      ? answer(id, { models: [{ id: "gemini-made-up", name: "Made Up", capabilities: { supports: { vision: false, tool_calls: true }, limits: { max_context_window_tokens: 128000, max_prompt_tokens: 100000, max_output_tokens: 4096 } } }] })
      : refuse(id, "Not signed in"),
    "account.getQuota": (id) => answer(id, { quotaSnapshots: { chat: { isUnlimitedEntitlement: true } } }),
    "llmInference.setProvider": (id) => ((lends = true), answer(id, {})),
    "llmInference.httpResponseStart": (id) => answer(id, {}),
    "llmInference.httpResponseChunk": (id) => answer(id, {}),
    "session.create": (id) => {
      const session = "s" + ++sequence;
      sessions.set(session, account?.login);
      answer(id, { sessionId: session });
    },
    "session.delete": (id, params) => (sessions.delete(params.sessionId), answer(id, {})),
    "session.send": (id, params) => {
      note("send");
      answer(id, {});
      // A runtime that wasn't told to route its requests here sends them to GitHub itself.
      if (lends) setTimeout(() => lend(params.sessionId), settings.lendMs ?? 0);
    },
    "session.accounts.login.begin": (id) => {
      rmSync(join(dir, "approve"), { force: true });
      answer(id, { flowId: "f1", step: { kind: "device-code", userCode: "MADE-UP1", verificationUri: "https://github.com/login/device" } });
    },
    "session.accounts.login.advance": (id, params) => {
      const file = join(dir, "approve");
      if (!existsSync(file)) return setTimeout(() => methods["session.accounts.login.advance"](id, params), 50);
      const login = readFileSync(file, "utf8").trim();
      keep({ login });
      sessions.set(params.sessionId, login);
      answer(id, { kind: "completed", result: { status: "completed", login, host: "https://github.com" } });
    },
    "session.accounts.login.cancel": (id) => answer(id, {}),
    "session.accounts.logout": (id) => (keep(null), answer(id, {})),
  };

  let buffered = Buffer.alloc(0);
  process.stdin.on("data", (chunk) => {
    buffered = Buffer.concat([buffered, chunk]);
    for (;;) {
      const head = buffered.indexOf("\r\n\r\n");
      if (head < 0) return;
      const length = Number(/content-length:\s*(\d+)/i.exec(buffered.subarray(0, head).toString())?.[1] ?? 0);
      if (buffered.length < head + 4 + length) return;
      const message = JSON.parse(buffered.subarray(head + 4, head + 4 + length).toString());
      buffered = buffered.subarray(head + 4 + length);
      // What Botkins answers to the stand-in's own requests needs nothing done.
      if (!message.method) continue;
      // What was asked of it, for a test that failed.
      note(message.method);
      const known = methods[message.method];
      if (known) known(message.id, message.params ?? {});
      else refuse(message.id, "Unhandled method " + message.method);
    }
  });
  process.stdin.on("end", () => {
    if (existsSync(join(dir, "stubborn"))) setInterval(() => {}, 1000);
    else process.exit(0);
  });
};
