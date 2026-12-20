// A stand-in for `pi` (desktop/providers/pi): `--version`, and `--mode rpc` with just enough of
// Pi's protocol for the adapter's tests. It writes what it was started with to FAKE_PI_LOG.
//
// A prompt containing "bash:<command>" asks Botkins' question (as extension.mjs would) and then
// "runs" the command when allowed; "fail" ends with a model error; anything else is answered
// with "echo: <prompt>". The reply streams as two text deltas. "early" in a prompt with a bash:
// command streams the call's toolcall_start/_delta/_end before it runs, as Pi does while the model
// writes the arguments; "dangle" starts a write call that is never executed. "slow" works a moment
// before it answers, so a `steer` can arrive: it is delivered before the reply (a user message_end,
// and " | steer: <text>" in the reply), except with "late", where it stays queued for clear_queue.
import { appendFileSync, readFileSync } from "node:fs";
// FAKE_SCRATCH=1: write a file in this process's temporary folder, as the real program's spill
// files do, so a test can see where its temporary folder points.
if (process.env.FAKE_SCRATCH === "1") {
  const { writeFileSync: write } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  write(join(tmpdir(), "fake-scratch-" + process.pid + ".log"), "spill");
}

const args = process.argv.slice(2);
if (args.includes("--help")) {
  console.log("--mode rpc");
  process.exit(0);
}
if (args.includes("--version")) {
  console.log("1.6.0");
  process.exit(0);
}
const log = (entry) => process.env.FAKE_PI_LOG && appendFileSync(process.env.FAKE_PI_LOG, JSON.stringify(entry) + "\n");
const described = JSON.parse(readFileSync(process.env.BOTKINS_PI_SESSION, "utf8"));
const home = Object.fromEntries(["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"].map(key => [key, process.env[key]]));
log({ started: { args, cwd: process.cwd(), agentDir: process.env.PI_CODING_AGENT_DIR, home, described } });

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
let model = (args[args.indexOf("--model") + 1] ?? "").split("/");
let thinking = args.includes("--thinking") ? args[args.indexOf("--thinking") + 1] : "medium";
const dialogs = new Map();
let next = 1;
const ask = (title, method = "select") =>
  new Promise((resolve) => {
    const id = "ui-" + next++;
    dialogs.set(id, resolve);
    send({ type: "extension_ui_request", id, method, title, ...(method === "select" && { options: ["allow", "deny", "more"] }) });
  });
let aborted = false;
const steers = [];

async function turn(text) {
  aborted = false;
  send({ type: "agent_start" });
  send({ type: "message_start", message: { role: "user" } });
  send({ type: "message_end", message: { role: "user", content: [{ type: "text", text }] } });
  if (/\bslow\b/.test(text)) await new Promise((resolve) => setTimeout(resolve, 200));
  const bash = /bash:(\S+)/.exec(text);
  const mcp = /mcp:([a-z0-9_-]+):([a-z0-9_-]+)/.exec(text);
  const own = /own:([a-z0-9_-]+)/.exec(text);
  const toolcall = (assistantMessageEvent) => send({ type: "message_update", assistantMessageEvent });
  if (text.includes("dangle")) toolcall({ type: "toolcall_start", contentIndex: 0, id: "call-9", toolName: "write" });
  if (bash && text.includes("early")) {
    toolcall({ type: "toolcall_start", contentIndex: 0, id: "call-1", toolName: "bash" });
    toolcall({ type: "toolcall_delta", contentIndex: 0, delta: '{"command":' });
    toolcall({ type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "call-1", name: "bash", arguments: { command: bash[1] } } });
    send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "toolUse" } });
  }
  if (bash || mcp || own) {
    const toolCallId = "call-1";
    const toolName = bash ? "bash" : mcp ? `mcp__${mcp[1]}__${mcp[2]}` : `mcp__botkins__${own[1]}`;
    const input = bash ? { command: bash[1] } : mcp ? { id: "x" } : { id: "bot" };
    const server = bash ? undefined : mcp?.[1] ?? "botkins";
    const remoteName = mcp?.[2] ?? own?.[1];
    const call = {
      toolCallId,
      toolName,
      input,
      ...(bash && { native: true }),
      ...(server && { mcpServerName: server, mcpToolName: remoteName, registryServer: server, registryTool: remoteName }),
    };
    const answer = await ask("botkins:permission " + JSON.stringify(call));
    log({ answer });
    let allowed = answer.value === "allow";
    let ran = input;
    let refused = "The person didn't allow this.";
    if (answer.value === "more") {
      const detail = await ask("botkins:detail " + JSON.stringify(toolCallId), "input");
      log({ detail });
      const parsed = detail.cancelled ? null : JSON.parse(detail.value);
      if (parsed?.input) [allowed, ran] = [true, parsed.input];
      else if (parsed?.deny) refused = parsed.reason;
    }
    log({ ran: allowed ? { toolName, input: ran } : null });
    send({ type: "tool_execution_start", toolCallId, toolName, args: ran });
    if (text.includes("slowtool")) await new Promise((resolve) => setTimeout(resolve, 300));
    const failed = allowed && text.includes("badtool");
    let result = {
      text: !allowed ? refused : failed ? "tool broke" : bash && !text.includes("run bash:") ? "ran " + (ran.command ?? bash[1]) : "ran",
      isError: !allowed || failed,
    };
    const now = JSON.parse(readFileSync(process.env.BOTKINS_PI_SESSION, "utf8"));
    if (now.postToolUse && !aborted) {
      const post = await ask("botkins:result " + JSON.stringify({ toolCallId, toolName, input: ran, isError: result.isError, text: result.text, ...(server && { mcpServerName: server, mcpToolName: remoteName }) }), "input");
      if (!post.cancelled) result = { ...result, ...JSON.parse(post.value) };
    }
    log({ result });
    send({ type: "tool_execution_end", toolCallId, toolName, isError: result.isError, result: { content: [{ type: "text", text: result.text }] } });
  }
  if (aborted) {
    send({ type: "agent_settled", aborted: true });
    return;
  }
  let said = text;
  if (!text.includes("late"))
    for (const steer of steers.splice(0)) {
      send({ type: "message_end", message: { role: "user", content: [{ type: "text", text: steer }] } });
      said += " | steer: " + steer;
    }
  const reply = (text.includes("fail") && !text.includes("failonce")) || text.includes("extra") ? "" : "echo: " + said;
  if (text.includes("failonce")) send({ type: "message_end", message: { role: "assistant", content: [], stopReason: "error", errorMessage: '502 {"error":{"message":"flaky"}}' } });
  // Pi's own words for a refused request: the status, then the provider's error as JSON.
  const error = text.includes("extra")
    ? '402 {"type":"error","error":{"type":"billing_error","message":"API Error: 400 You\'re out of extra usage. Add more at claude.ai/settings/usage and keep going."}}'
    : "The plan said no.";
  for (const part of reply ? [reply.slice(0, 4), reply.slice(4)] : []) send({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: part } });
  // "filtered": some text, then the provider's content filter stops the reply (pi-ai openai-completions).
  const filtered = text.includes("filtered");
  send({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: reply }], stopReason: reply && !filtered ? "stop" : "error", ...((!reply || filtered) && { errorMessage: filtered ? "Provider finish_reason: content_filter" : error }), usage: { input: 100, output: 7, cacheRead: 20, cacheWrite: 3, totalTokens: 130 } },
  });
  send({ type: "agent_end", messages: [] });
  send({ type: "agent_settled", aborted: false });
}

let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (let at; (at = buffer.indexOf("\n")) >= 0; ) {
    const line = buffer.slice(0, at);
    buffer = buffer.slice(at + 1);
    const command = JSON.parse(line);
    log({ command });
    const ok = (data) => send({ type: "response", id: command.id, command: command.type, success: true, ...(data && { data }) });
    switch (command.type) {
      case "extension_ui_response":
        dialogs.get(command.id)?.(command);
        dialogs.delete(command.id);
        break;
      case "get_commands":
        ok({ commands: args.includes("/fixture/pi-package") ? [
          { name: "skill:garden", description: "Garden skills", source: "skill" },
          { name: "show-garden", description: "Show the garden", source: "extension" },
        ] : [] });
        break;
      case "get_state":
        ok({ model: { provider: model[0], id: model[1] }, thinkingLevel: thinking });
        break;
      case "set_model":
        model = [command.provider, command.modelId];
        ok({ provider: command.provider, id: command.modelId });
        break;
      case "set_thinking_level":
        thinking = command.level;
        ok();
        break;
      case "prompt":
        if (command.message === "/show-garden") {
          ok({ disposition: "handled" });
          break;
        }
        ok({ disposition: "started" });
        void turn(command.message);
        break;
      case "abort":
        aborted = true;
        ok();
        break;
      case "steer":
        steers.push(command.message);
        ok({ disposition: "queued" });
        break;
      case "clear_queue":
        ok({ steering: steers.splice(0), followUp: [] });
        break;
      case "compact":
        ok({ summary: "short" });
        break;
      default:
        send({ type: "response", id: command.id, command: command.type, success: false, error: "Unknown command" });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
