// A per-turn runner for text-only team chats. The host owns model routing and credentials.
// The container has a single request/response pipe, no workspace, services or network.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { KEYED_IDS } from "./providers/keyed/config.mjs";
import { roleOfMember, memberInChat, hasAction } from "./link/team.mjs";

export const RUNNER_IMAGE = "node:24-alpine@sha256:0b019592717d952c939500c73f855a8441f7b6d0b9ad4b4cdcaf086c7de477c4";
const unavailable = "Isolated chat requires Docker and the Botkins runner image. See the Teams setup guide.";
const needsModel = "Choose an OpenAI API, OpenRouter or Azure Foundry chat completions model for this isolated bot.";

export function isolatedChat(team, chat, writer) {
  return !!chat && (chat.isolated === true || [chat.createdBy, writer, ...(team?.chats?.[chat.id] ?? [])]
    .some(id => id && id !== "owner" && roleOfMember(team, id)?.isolated));
}

export function isolatedInput(ws, chat, text, options) {
  const member = options.author?.memberId;
  let team = ws.teamOf?.();
  // The workspace's chat membership view is authoritative, including in a split host.
  if (team && chat && ws.peopleOf) team = { ...team, chats: { [chat.id]: (ws.teamChatPeople ?? ws.chatPeople).call(ws, chat.id).invited } };
  // Also check when a queued message is about to start. The link may have
  // disconnected, or a newer team snapshot may have arrived since submission.
  const isolated = isolatedChat(team, chat, member);
  if ((ws.linkedTeam || isolated) && member && member !== "owner" && (!memberInChat(team, chat, member) ||
      !hasAction(roleOfMember(team, member)?.perms, "agents", "chat"))) {
    throw new Error("This chat is no longer shared with your role.");
  }
  if (!isolated) return;
  if (chat.botIds?.length || chat.projectChat || chat.channel || chat.hostDispatch || chat.helper || chat.schedules?.length ||
      options.attachments?.length || options.mentions?.length || options.agent || options.scheduleId != null || options.workflowRunId ||
      options.delivery === "interrupt" || String(text).trimStart().startsWith("/")) {
    throw new Error("Use a single-bot text chat without commands, mentions or uploads for isolated work.");
  }
  if (ws.active.has(chat.id)) throw new Error("Wait for this isolated turn to finish before sending again.");
  // Keep the conversation isolated even after the person leaves. Its text must never be
  // replayed into a regular harness with local tools.
  chat.isolated = true;
}

// This function is self-contained. Neither the worker nor the model can supply a URL,
// headers, a tool name or a provider selection to the host.
async function runner() {
  const lines = require("node:readline").createInterface({ input: process.stdin });
  const input = lines[Symbol.asyncIterator]();
  const receive = async () => JSON.parse((await input.next()).value);
  const { name, turns } = await receive();
  const messages = [{ role: "system", content: "You are " + name + ", a team assistant. Work only with this conversation. You have no tools, files or access to the host." }];
  let remaining = 64000;
  const recent = [];
  for (const turn of turns.reverse()) {
    if (remaining <= 0) break;
    const content = turn.text.slice(0, remaining);
    recent.unshift({ role: turn.role, content });
    remaining -= content.length;
  }
  console.log(JSON.stringify({ messages: [...messages, ...recent] }));
  const reply = await receive();
  if (typeof reply !== "string" || !reply.trim()) process.exit(1);
  console.log(JSON.stringify({ text: reply }));
  lines.close();
}

export function runIsolated({ name, turns, infer, signal }) {
  signal.throwIfAborted();
  const id = "botkins-turn-" + randomUUID();
  const worker = spawn("docker", [
    "run", "--pull=never", "--rm", "--name", id, "-i", "--network=none", "--read-only", "--cap-drop=ALL",
    "--security-opt=no-new-privileges", "--user=65534:65534", "--pids-limit=32", "--memory=128m", "--cpus=1",
    "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=8m", RUNNER_IMAGE, "node", "-e", "(" + runner.toString() + ")()",
  ], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: worker.stdout });
    let settled = false;
    let phase = "request";
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", cancel);
      lines.close();
      worker.stdin.end();
      if (err) {
        worker.kill();
        spawn("docker", ["rm", "-f", id], { stdio: "ignore", windowsHide: true }).on("error", () => {}).unref();
        reject(err);
      } else resolve(value);
    };
    const cancel = () => finish(new Error("Isolated turn stopped."));
    signal.addEventListener("abort", cancel, { once: true });
    const failed = () => finish(new Error(unavailable));
    worker.on("error", failed).on("close", failed);
    worker.stdin.on("error", failed);
    lines.on("line", async line => {
      try {
        const body = JSON.parse(line);
        if (phase === "request" && Array.isArray(body.messages)) {
          phase = "pending";
          const reply = await infer(body.messages, signal);
          if (settled) return;
          phase = "reply";
          worker.stdin.write(JSON.stringify(reply) + "\n");
        } else if (phase === "reply" && typeof body.text === "string") finish(null, body.text);
        else failed();
      } catch (error) {
        finish(new Error(phase === "pending" ? "The selected model could not answer this isolated turn. Check the provider and chat completions support." : unavailable));
      }
    });
    worker.stdin.write(JSON.stringify({ name, turns }) + "\n");
  });
}

export async function isolatedReply(ws, chat, bot, task) {
  const choice = ws.effectiveModel(chat);
  const provider = KEYED_IDS.includes(choice?.provider) && ws.providers.get(choice.provider);
  if (!provider || !choice.model || !ws.providers.enabled().includes(provider)) throw new Error(needsModel);
  const controller = new AbortController();
  task.session = { abort: async () => controller.abort(), isAlive: () => !controller.signal.aborted };
  task.opened(null);
  const turns = chat.messages.filter(m => (m.role === "user" || m.role === "assistant") && typeof m.text === "string")
    .slice(-32).map(m => ({ role: m.role, text: m.text.slice(0, 32000) }));
  return runIsolated({
    name: bot.name, turns, signal: controller.signal,
    infer: async (messages, signal) => {
      const connection = provider.connection();
      if (!connection) throw new Error(needsModel);
      const url = new URL(connection.baseUrl.replace(/\/+$/, "") + "/chat/completions");
      for (const [k, v] of Object.entries(connection.query ?? {})) url.searchParams.set(k, v);
      const response = await fetch(url, {
        signal, redirect: "error", method: "POST", headers: { ...connection.headers, "content-type": "application/json" },
        body: JSON.stringify({ model: choice.model, messages, stream: false }),
      });
      if (!response.ok) throw new Error(needsModel);
      const reply = (await response.json()).choices?.[0]?.message?.content;
      if (typeof reply !== "string" || !reply.trim()) throw new Error(needsModel);
      return reply.slice(0, 128000);
    },
  });
}
