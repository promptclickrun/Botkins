// Scenarios for the channel manager, run on the JavaScript ChannelManager with a stand-in workspace, vault and adapter.
// The Rust test runs the same steps on its manager and compares what each step answered and what was sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load, NOW } from "./lib.mjs";

const { ChannelManager } = await load("channels/index.mjs");

const BOTS = [
  { id: "bot_a", name: "Alpha" },
  { id: "bot_b", name: "Beta" },
];
const TOKEN = "tg-secret-token-123";
const telegram = (extra = {}) => ({ kind: "telegram", label: "Team bot", botId: "bot_a", secrets: { botToken: TOKEN }, ...extra });

/** Each scenario is a list of steps. `conn` and `chat` count from 0 in the order made. */
export const SCENARIOS = {
  pairing: [
    { op: "add", input: telegram() },
    { op: "inbound", conn: 0, event: { conversationId: "dm1", sender: { id: "u1", display: "Una" }, text: "hello", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "dm1", sender: { id: "u1", display: "Una" }, text: "hello again", isDirect: true } },
    { op: "pairList", conn: 0 },
    { op: "pairApprove", conn: 0 },
    { op: "pairApprove", conn: 0 },
    { op: "inbound", conn: 0, event: { conversationId: "dm1", sender: { id: "u1", display: "Una" }, text: "now I may write", isDirect: true } },
    { op: "finish", chat: 0, replies: [{ text: "Hello paired human!" }] },
    { op: "inbound", conn: 0, event: { conversationId: "dm2", sender: { id: "u2", display: "Bo" }, text: "me too", isDirect: true } },
    { op: "pairDeny", conn: 0 },
    { op: "pairDeny", conn: 0 },
    { op: "inbound", conn: 0, event: { conversationId: "dm1", sender: { id: "u1", display: "Una" }, text: "token " + TOKEN + " leaked", isDirect: true } },
    { op: "finish", chat: 0, replies: [{ text: "Your token is " + TOKEN + " ok" }] },
    { op: "notifyDestinations", conn: 0 },
    { op: "logs", conn: 0 },
    { op: "list" },
  ],
  denials: [
    { op: "add", input: telegram({ policy: { dm: "allowlist", allowlist: [{ senderId: "friend", display: "Friend" }] } }) },
    { op: "inbound", conn: 0, event: { conversationId: "c1", sender: { id: "stranger" }, text: "hi", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "c2", sender: { id: "friend", display: "Friend" }, text: "hi", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "G1", sender: { id: "friend" }, text: "hi group", isDirect: false, mentionsBot: true } },
    { op: "setPolicy", conn: 0, patch: { groups: { enabled: true, channels: ["G1"], mode: "mention" } } },
    { op: "inbound", conn: 0, event: { conversationId: "G2", sender: { id: "friend" }, text: "elsewhere", isDirect: false, mentionsBot: true } },
    { op: "inbound", conn: 0, event: { conversationId: "G1", sender: { id: "friend" }, text: "no mention", isDirect: false } },
    { op: "inbound", conn: 0, event: { conversationId: "G1", threadId: "t9", sender: { id: "friend" }, text: "with mention", isDirect: false, mentionsBot: true } },
    { op: "inbound", conn: 0, event: { conversationId: "G1", sender: { id: "other-bot", isBot: true }, text: "beep", isDirect: false, mentionsBot: true } },
    { op: "inbound", conn: 0, event: { conversationId: "G1", sender: { id: "me" }, text: "my own", isDirect: false, mentionsBot: true, isSelf: true } },
    { op: "inbound", conn: 0, event: { conversationId: "", sender: { id: "friend" }, text: "x" } },
    { op: "inbound", conn: 0, event: { conversationId: "c2", sender: { id: "" }, text: "x" } },
    { op: "setPolicy", conn: 0, patch: { limits: { maxInboundLength: 5 } } },
    { op: "inbound", conn: 0, event: { conversationId: "c2", sender: { id: "friend" }, text: "far too long", isDirect: true } },
    { op: "setPolicy", conn: 0, patch: { dm: "off", limits: { maxInboundLength: 4000 } } },
    { op: "inbound", conn: 0, event: { conversationId: "c2", sender: { id: "friend" }, text: "hi", isDirect: true } },
    { op: "pause", conn: 0 },
    { op: "inbound", conn: 0, event: { conversationId: "c2", sender: { id: "friend" }, text: "hi", isDirect: true } },
    { op: "resume", conn: 0 },
    { op: "logs", conn: 0, options: { limit: 5 } },
    { op: "logs" },
  ],
  limits: [
    { op: "add", input: telegram({ policy: { dm: "open", allowlist: [{ senderId: "a" }, { senderId: "b" }, { senderId: "c" }], limits: { senderPerMinute: 2, connectionPerMinute: 3, dailyTurnCap: 2 } } }) },
    { op: "inbound", conn: 0, event: { conversationId: "a", sender: { id: "a" }, text: "1", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "a", sender: { id: "a" }, text: "2", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "a", sender: { id: "a" }, text: "3", isDirect: true } },
    { op: "setPolicy", conn: 0, patch: { limits: { dailyTurnCap: 50 } } },
    { op: "inbound", conn: 0, event: { conversationId: "b", sender: { id: "b" }, text: "4", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "c", sender: { id: "c" }, text: "5", isDirect: true } },
    { op: "setPolicy", conn: 0, patch: { limits: { dailyTurnCap: 3, senderPerMinute: 30, connectionPerMinute: 100 } } },
    { op: "inbound", conn: 0, event: { conversationId: "c", sender: { id: "c" }, text: "6", isDirect: true } },
    { op: "inbound", conn: 0, event: { conversationId: "c", sender: { id: "c" }, text: "7", isDirect: true } },
    { op: "list" },
    { op: "logs", conn: 0 },
  ],
  replies: [
    { op: "add", input: telegram({ policy: { dm: "open", allowlist: [{ senderId: "u" }], interimMessages: true } }) },
    { op: "inbound", conn: 0, event: { conversationId: "u", sender: { id: "u", display: "U" }, text: "go", isDirect: true } },
    { op: "interim", chat: 0, text: "Looking into it." },
    { op: "finish", chat: 0, replies: [{ text: "Looking into it.", interim: true }, { text: "Here is a long answer. " + "word ".repeat(80) }] },
    { op: "setPolicy", conn: 0, patch: { interimMessages: false } },
    { op: "inbound", conn: 0, event: { conversationId: "u", sender: { id: "u", display: "U" }, text: "again", isDirect: true } },
    { op: "interim", chat: 0, text: "Not sent live." },
    { op: "finish", chat: 0, replies: [{ text: "Not sent live.", interim: true }, { text: "  Final.  " }] },
    { op: "inbound", conn: 0, event: { conversationId: "u", sender: { id: "u", display: "U" }, text: "only interims", isDirect: true } },
    { op: "finish", chat: 0, replies: [{ text: "first thought", interim: true }, { text: "last thought", interim: true }] },
    { op: "inbound", conn: 0, event: { conversationId: "u", sender: { id: "u", display: "U" }, text: "silent please", isDirect: true } },
    { op: "finish", chat: 0, replies: [{ text: "ignored" }], run: { silent: true } },
    { op: "bind", conn: 0, bot: "Beta" },
    { op: "inbound", conn: 0, event: { conversationId: "u", sender: { id: "u", display: "U" }, text: "after bind", isDirect: true } },
    { op: "bind", conn: 0, bot: "nobody" },
    { op: "list" },
  ],
  management: [
    { op: "add", input: { kind: "carrierpigeon" } },
    { op: "add", input: { kind: "telegram" } },
    { op: "add", input: { kind: "telegram", botId: "nobody", secrets: { botToken: TOKEN } } },
    { op: "add", input: { kind: "telegram", transport: "carrier", secrets: { botToken: TOKEN } } },
    { op: "add", input: { kind: "slack", label: "  Work  ", secrets: { botToken: "xoxb-1111", appToken: "xapp-2222" }, enabled: false, webhookRouteId: "route-1" } },
    { op: "add", input: telegram({ label: "Pip", botId: "Beta" }) },
    { op: "add", input: { kind: "imessage", botHostId: "other-mac", botId: "x" } },
    { op: "add", input: { kind: "imessage", transport: "imsg_node" } },
    { op: "list" },
    { op: "update", conn: 1, patch: { label: "Renamed", policy: { dm: "allowlist" }, secrets: { botToken: "new-token-4567" } } },
    { op: "update", conn: 1, patch: { enabled: false } },
    { op: "update", conn: 1, patch: { enabled: true } },
    { op: "update", conn: 0, patch: { botId: "bot_b" } },
    { op: "update", conn: 0, patch: { botId: "missing" } },
    { op: "test", conn: 1 },
    { op: "webhook", route: "route-1", body: { conversationId: "x", sender: { id: "y" }, text: "hi", isDirect: true } },
    { op: "webhook", route: "nope", body: {} },
    { op: "enable", conn: 0 },
    { op: "webhook", route: "route-1", body: { conversationId: "x", sender: { id: "y" }, text: "hi", isDirect: true } },
    { op: "remove", conn: 1 },
    { op: "remove", conn: 1 },
    { op: "list" },
    { op: "logs" },
  ],
  notify: [
    { op: "add", input: telegram({ policy: { dm: "open", allowlist: [{ senderId: "owner", display: "Owner" }], groups: { enabled: true, channels: ["G7"], mode: "all" } } }) },
    { op: "notifyDestinations", conn: 0 },
    { op: "notifyDestinations" },
    { op: "checkNotify", targets: [{ connectionId: "$0", conversationId: "owner" }] },
    { op: "checkNotify", targets: [{ connectionId: "$0", conversationId: "stranger" }] },
    { op: "checkNotify", targets: [{ connectionId: "ch_missing", conversationId: "x" }] },
    { op: "checkNotify", targets: [{ connectionId: "$0", conversationId: "stranger" }], keep: [{ connectionId: "$0", conversationId: "stranger" }] },
    { op: "checkNotify", targets: "nope" },
    { op: "describeNotify", targets: [{ connectionId: "$0", conversationId: "owner" }, { connectionId: "$0", conversationId: "G7" }, { connectionId: "zzz", conversationId: "q" }] },
    { op: "notify", target: { connectionId: "$0", conversationId: "owner" }, title: "Routine done", body: "All good. " + TOKEN },
    { op: "notify", target: { connectionId: "$0", conversationId: "G7", threadId: "th" }, title: "", body: "" },
    { op: "notify", target: { connectionId: "$0", conversationId: "stranger" }, title: "x", body: "y" },
    { op: "notify", target: { connectionId: "nope", conversationId: "owner" }, title: "x", body: "y" },
    { op: "notify", target: "bad", title: "x", body: "y" },
    { op: "pause", conn: 0 },
    { op: "notify", target: { connectionId: "$0", conversationId: "owner" }, title: "x", body: "y" },
    { op: "logs", conn: 0 },
  ],
};

/** The same ids, times and codes on both sides. */
export function normalizer() {
  const ids = new Map();
  const name = (value, prefix) => {
    if (!ids.has(value)) ids.set(value, `${prefix}${ids.size}`);
    return ids.get(value);
  };
  const TIMES = new Set(["time", "createdAt", "updatedAt", "lastEventAt", "expiresAt", "addedAt", "connectedAt", "nextRetryAt"]);
  const walk = (value, key) => {
    if (typeof value === "string") {
      let text = value.replace(/ch_[0-9a-f]{12}/g, (id) => name(id, "<conn "));
      text = text.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => name(id, "<id "));
      text = text.replace(/(approve code |pair approve |matches code ")[A-Z0-9]{6}/g, "$1CODE");
      return key === "code" ? "CODE" : text;
    }
    if (Array.isArray(value)) return value.map((item) => walk(item, key));
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        out[k] = TIMES.has(k) && typeof v === "number" ? "T" : k === "date" && typeof v === "string" ? "D" : walk(v, k);
      }
      return out;
    }
    return value;
  };
  return (value) => walk(JSON.parse(JSON.stringify(value ?? null)), "");
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 5));
}

async function play(steps) {
  const dir = mkdtempSync(join(tmpdir(), "bk-channels-gen-"));
  try {
    const sent = [];
    const submits = [];
    const alerts = [];
    const vault = new Map();
    let counter = 0;
    let runs = 0;
    const chats = [];
    const state = { bots: BOTS.map((bot) => ({ ...bot })), chats, channels: [], settings: {} };
    const workspace = {
      dir,
      state,
      save() {},
      notify() {},
      events: { on() {} },
      chat: (id) => chats.find((chat) => chat.id === id),
      createChat(botId, title) {
        const chat = { id: "11111111-0000-4000-8000-" + String(chats.length).padStart(12, "0"), botId, title, time: NOW, createdAt: NOW, messages: [], established: false };
        chats.unshift(chat);
        return chat.id;
      },
      async submit(chatId, text, options) {
        const chat = chats.find((candidate) => candidate.id === chatId);
        const run = { id: "run-" + ++runs, status: "Working" };
        chat.currentRun = run;
        chat.messages.push({ role: "user", text, runId: run.id });
        submits.push({ chat: chatId, text, attachments: options?.attachments ?? [], title: options?.title });
        return { runId: run.id };
      },
    };
    const fake = {
      capabilities: { maxLength: 200, markdownFlavor: "plain", threads: true, files: true },
      async start(ctx) {
        ctx.onStatus({ state: "connected", detail: "Fake connected" });
      },
      async stop() {},
      async send(message) {
        sent.push({ conversationId: message.conversationId, ...(message.threadId && { threadId: message.threadId }), text: message.text });
        return { ok: true, id: "out-" + sent.length };
      },
      async typing() {},
      async test() {
        return { ok: true, detail: "Fake test OK" };
      },
      async handleWebhook({ rawBody }) {
        return { status: 200, body: { ok: true }, events: [JSON.parse(String(rawBody || "{}"))] };
      },
    };
    const manager = new ChannelManager({
      workspace,
      vault: {
        put(secret) {
          const ref = "vault:v" + ++counter;
          vault.set(ref, secret);
          return ref;
        },
        get: (ref) => vault.get(ref),
        remove: (ref) => vault.delete(ref),
      },
      adapters: { telegram: () => fake, slack: () => fake, imessage: () => fake },
      notifyOwner: (alert) => alerts.push(alert),
      remoteTurnBridge: { async listRemoteBots() { return []; }, async checkBot() { return { ok: false, detail: "Remote host unavailable." }; } },
    });
    const normalize = normalizer();
    const answers = [];
    const conns = [];
    let lastCode = "";
    const resolve = (value) => JSON.parse(JSON.stringify(value ?? null).replaceAll("$0", conns[0] ?? "$0"));
    for (const step of steps) {
      let result;
      try {
        const id = conns[step.conn ?? 0];
        switch (step.op) {
          case "add": {
            const added = await manager.add(step.input);
            conns.push(added.id);
            result = added;
            break;
          }
          case "list": result = manager.list(); break;
          case "update": result = await manager.update(id, step.patch); break;
          case "enable": result = await manager.update(id, { enabled: true }); break;
          case "remove": result = await manager.remove(id ?? "ch_gone"); break;
          case "pause": result = await manager.pause(id); break;
          case "resume": result = await manager.resume(id); break;
          case "bind": result = await manager.bind(id, step.bot, step.options ?? null); break;
          case "setPolicy": result = manager.setPolicy(id, step.patch); break;
          case "test": result = await manager.test(id); break;
          case "pairList": result = manager.pairList(id); break;
          case "pairApprove": result = await manager.pairApprove(lastCode, id); break;
          case "pairDeny": result = manager.pairDeny(lastCode, id); break;
          case "logs": {
            // The Rust host deliberately stopped recording the account's own messages in 0.18.9.
            // The JavaScript host is frozen, so make its generated vector describe that one known
            // difference before applying the requested limit. Filtering after a limited read would
            // incorrectly leave a short page instead of bringing in the next real activity entry.
            const options = step.options ?? {};
            const limit = Math.max(1, Math.min(500, Number(options.limit) || 100));
            result = manager
              .logs(step.conn === undefined ? null : id, { ...options, limit: 500 })
              .filter((entry) => !(entry.decision === "ignored_bot" && entry.reason === "self_message"))
              .slice(0, limit);
            break;
          }
          case "notifyDestinations": result = manager.notifyDestinations(step.conn === undefined ? null : id); break;
          case "checkNotify": result = manager.checkNotifyTargets(resolve(step.targets), { keep: resolve(step.keep ?? []) }); break;
          case "describeNotify": result = manager.describeNotifyTargets(resolve(step.targets)); break;
          case "notify": result = await manager.notify(resolve(step.target), { title: step.title, body: step.body, sourceId: "src-1" }); break;
          case "webhook": {
            const route = (await manager.handleWebhook(step.route, { method: "POST", headers: {}, rawBody: JSON.stringify(step.body) }));
            result = route;
            break;
          }
          case "inbound": {
            const outcome = await manager.handleInbound(id, step.event);
            if (outcome.code) lastCode = outcome.code;
            const { pending, ...rest } = outcome;
            if (pending) await pending;
            result = rest;
            break;
          }
          case "interim": {
            const chat = chats[chats.length - 1 - step.chat];
            const run = chat.currentRun;
            chat.messages.push({ role: "assistant", text: step.text, runId: run.id, interim: true });
            await manager.handleInterim(chat, run);
            result = null;
            break;
          }
          case "finish": {
            const chat = chats[chats.length - 1 - step.chat];
            const run = { ...chat.currentRun, status: "Completed", ...(step.run ?? {}) };
            const have = chat.messages.filter((m) => m.role === "assistant" && m.runId === run.id).length;
            const interims = chat.messages.filter((m) => m.role === "assistant" && m.runId === run.id && m.interim).map((m) => m.text);
            for (const reply of step.replies) {
              if (reply.interim && interims.includes(reply.text)) continue;
              chat.messages.push({ role: "assistant", text: reply.text, runId: run.id, ...(reply.interim && { interim: true }) });
            }
            void have;
            await manager.handleTurnFinished({ chat, run });
            result = null;
            break;
          }
          default: throw new Error("unknown step " + step.op);
        }
        await settle();
        answers.push({ ok: result === undefined ? null : result });
      } catch (error) {
        answers.push({ err: String(error?.message ?? error) });
      }
    }
    // Secrets never appear in what went out or in the records.
    const out = {
      answers: answers.map(normalize),
      sent: sent.map(normalize),
      submits: submits.map(normalize),
      alerts: alerts.map(normalize),
      chats: chats.slice().reverse().map((chat) => normalize({ title: chat.title, botId: chat.botId, channel: chat.channel, established: chat.established, restartSession: chat.restartSession, messages: chat.messages.length })),
      vault: [...vault.values()],
    };
    for (const key of manager.running.keys()) await manager.stopConnection(key);
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function generate() {
  const out = {};
  for (const [name, steps] of Object.entries(SCENARIOS)) out[name] = { steps, expected: await play(steps) };
  return out;
}
