// A program that speaks the Agent Client Protocol, for the tests: what a prompt's last line says
// decides what it does. It writes what it heard to $STANDIN_HOME/seen.jsonl.
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const home = process.env.STANDIN_HOME;
// The check that finds the program starts it without the test's variables, and nothing is noted then.
const note = (entry) => home && appendFileSync(join(home, "seen.jsonl"), JSON.stringify({ pid: process.pid, ...entry }) + "\n");
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const update = (sessionId, body) => send({ method: "session/update", params: { sessionId, update: body } });
const text = (sessionId, words) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: words } });
const known = () => (existsSync(join(home, "sessions.json")) ? JSON.parse(readFileSync(join(home, "sessions.json"), "utf8")) : []);

let next = 100;
const waiting = new Map();
const ask = (method, params) => new Promise((resolve) => {
  const id = next++;
  waiting.set(id, resolve);
  send({ id, method, params });
});
const stops = new Map();
const servers = new Map();

const opened = {
  models: {
    currentModelId: "standin-1",
    availableModels: [{ modelId: "standin-1", name: "Standin One", description: "small" }, { modelId: "standin-2", name: "Standin Two" }],
  },
  configOptions: [{ id: "effort", type: "select", category: "thought_level", currentValue: "low", options: [{ value: "low" }, { value: "high" }] }],
};

async function callBotkins(sessionId, name, args) {
  const server = servers.get(sessionId).find((entry) => entry.name === "botkins");
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  for (const header of server.headers) headers[header.name] = header.value;
  const rpc = async (id, method, params) => {
    const answer = await fetch(server.url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const body = await answer.text();
    const data = body.startsWith("{") ? body : body.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).filter((line) => line.includes('"result"')).pop();
    return JSON.parse(data).result;
  };
  await rpc(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "standin", version: "1" } });
  const listed = await rpc(2, "tools/list", {});
  note({ tools: listed.tools.map((tool) => tool.name) });
  const result = await rpc(3, "tools/call", { name, arguments: args });
  return result.content.map((part) => part.text).join("\n");
}

async function prompt(id, { sessionId, prompt: parts }) {
  // The message follows the line that names who is talking. Notes about what changed may follow it.
  const lines = parts[0].text.split("\n");
  const speaker = lines.findLastIndex((line) => line.startsWith("[Botkins: you are talking with"));
  const word = speaker >= 0 ? lines[speaker + 1] : lines.filter((line) => line.trim()).pop();
  const done = (stopReason = "end_turn", usage) => send({ id, result: { stopReason, ...(usage && { usage }) } });
  if (word === "wait" || word === "deaf") {
    text(sessionId, "working");
    if (word === "deaf") return void setInterval(() => {}, 1000);
    await new Promise((resolve) => stops.set(sessionId, resolve));
    return done("cancelled");
  }
  if (word === "tool") {
    const call = { toolCallId: "c1", title: "touch x", kind: "execute", rawInput: { command: "touch x" } };
    update(sessionId, { sessionUpdate: "tool_call", status: "pending", ...call });
    const answer = await ask("session/request_permission", {
      sessionId,
      toolCall: call,
      options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }, { optionId: "no", name: "No", kind: "reject_once" }],
    });
    note({ permission: answer.outcome });
    const yes = answer.outcome.optionId === "yes";
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c1", status: yes ? "completed" : "failed", content: [{ type: "content", content: { type: "text", text: yes ? "ran" : "not allowed" } }] });
    text(sessionId, yes ? "did it" : "did not");
    return done();
  }
  if (word === "board") {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c2", title: "botkins: board_add", kind: "other", rawInput: { title: "milk" } });
    const said = await callBotkins(sessionId, "board_add", { title: "milk" });
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c2", status: "completed", rawOutput: said });
    text(sessionId, "board said " + said);
    return done();
  }
  if (word === "acting") {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c3", title: "rm y", kind: "delete", status: "in_progress", rawInput: { path: "/tmp/y" } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "c3", status: "completed" });
    text(sessionId, "removed");
    return done();
  }
  if (word === "crash") {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "c4", title: "make deploy", kind: "execute", status: "in_progress", rawInput: { command: "make deploy" } });
    process.stderr.write("standin fell over\n");
    return void setTimeout(() => process.exit(3), 200);
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  update(sessionId, { sessionUpdate: "usage_update", used: 10, size: 1000 });
  update(sessionId, { sessionUpdate: "plan", entries: [{ content: "answer", status: "in_progress" }] });
  text(sessionId, "Hello ");
  text(sessionId, word);
  // A step left open would have the host ask the agent to keep going.
  update(sessionId, { sessionUpdate: "plan", entries: [{ content: "answer", status: "completed" }] });
  done("end_turn", { inputTokens: 12, outputTokens: 3, cachedReadTokens: 4, totalTokens: 15 });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (!method) return waiting.get(id)?.(message.result);
  const reply = (result) => send({ id, result });
  const env = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? null };
  // A mark is for the one start that finds it. It is taken before the greeting is noted: a test that waits for the
  // note may end this program at once, and a mark left behind would be the next start's.
  const once = (name) => method === "initialize" && home && existsSync(join(home, name)) && (rmSync(join(home, name)), true);
  const [fails, hangs, slow] = ["fails", "hangs", "slow"].map(once);
  note({ method, params, ...(method === "initialize" && { env }) });
  if (method === "initialize") {
    if (fails) return send({ id, error: { code: -32603, message: "standin couldn't start" } });
    // A program that hangs doesn't end because its input does: only a kill ends it.
    if (hangs) return void setTimeout(() => process.exit(0), 300000);
    const hello = () => reply({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      agentInfo: { name: "standin", title: "Stand-in", version: "1.2.3" },
    });
    return slow ? void setTimeout(hello, 700) : hello();
  }
  if (method === "session/new") {
    if (existsSync(join(home, "signed-out"))) return send({ id, error: { code: -32000, message: "Authentication required" } });
    const sessionId = `s-${known().length + 1}`;
    writeFileSync(join(home, "sessions.json"), JSON.stringify([...known(), sessionId]));
    servers.set(sessionId, params.mcpServers);
    return reply({ sessionId, ...opened });
  }
  if (method === "session/load") {
    if (!known().includes(params.sessionId) || existsSync(join(home, "lost"))) return send({ id, error: { code: -32602, message: "Session not found" } });
    servers.set(params.sessionId, params.mcpServers);
    text(params.sessionId, "words from before");
    return reply(opened);
  }
  if (method === "session/cancel") return stops.get(params.sessionId)?.();
  if (method === "session/prompt") return void prompt(id, params);
  if (id !== undefined) reply({});
});
