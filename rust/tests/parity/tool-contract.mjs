// What changed since the JavaScript host was frozen. Build expected native
// cards from its offered tools only. The Rust transcript always stays intact.
import assert from "node:assert/strict";

const onDemand = "how_to_botkins memory_explain memory_forget note_add note_list note_resolve people_read proactive_rule proactive_trace render_card render_ui session_search side_pane_show task_create task_list wiki_read wiki_search".split(" ");

// Exercise exactly the native defaults on the older host, through its actual
// policy and discovery paths. Off/denied tools must still stay unavailable.
export async function sameLoading(h, bot) {
  if (h.host.kind !== "js") return;
  for (const name of onDemand) await h.raw("setBotToolPolicy", bot.id, name, "deferred", { scope: "tool" });
}

export function offeredLine(line) {
  const before = "More tools, found on demand: ";
  const after = ". Use tool_search, then tool_get or tool_call.";
  if (!line.startsWith(before) || !line.endsWith(after)) return line;
  return "Use tool_call directly for " + onDemand.join(", ") +
    ". Use tool_get for schemas and tool_search to find other tools by keyword or family. Available families: " +
    line.slice(before.length, -after.length) + ".";
}

// The frozen engine wrapped a failed execution as JSON. The native model
// receives plain text. Do not normalize other errors or successful results.
export function nativeResult(h, value) {
  if (h.host.kind !== "js" || !value?.startsWith('{"error":{"type":"tool.execution","message":')) return value;
  const failure = JSON.parse(value);
  assert.equal(typeof failure.error.message, "string");
  assert.deepEqual(failure, { error: { type: "tool.execution", message: failure.error.message }, content: [] });
  return "Tool failed: " + failure.error.message;
}

const text = { type: "string" };
const local = (name, description, properties, required) =>
  [name, description, { type: "object", properties, required, additionalProperties: false }];
const shell = process.platform === "win32" || process.env.BOTKINS_TEST_WINE ? "cmd.exe" : "/bin/sh";
const files = {
  edit: local("edit", "Replace a unique exact oldString in a workspace-relative UTF-8 file.", { filePath: text, oldString: text, newString: text }, ["filePath", "oldString", "newString"]),
  glob: local("glob", "Match paths with *, ? or ** under a workspace directory (default root).", { pattern: text, path: text }, ["pattern"]),
  grep: local("grep", "Search UTF-8 files recursively by Rust regex under a workspace directory (default root). Show path, line number and match.", { pattern: text, path: text }, ["pattern"]),
  list: local("list", "List one workspace-relative directory (default root).", { path: text }, []),
  read: local("read", "Read numbered UTF-8 lines from a workspace-relative file. Offset defaults to 1.", {
    filePath: text, offset: { type: "integer", minimum: 1 }, limit: { type: "integer", minimum: 1, maximum: 2000 },
  }, ["filePath"]),
  shell: local("shell", `Run a command in a fresh ${shell} in the session folder. Wait unless background is true.`, {
    command: text, description: { type: "string", description: "Brief purpose." },
    background: { type: "boolean", description: "Let this command continue after the reply." },
  }, ["command"]),
  write: local("write", "Create a new UTF-8 file in an existing workspace-relative directory. Never overwrite.", { filePath: text, content: text }, ["filePath", "content"]),
};

function teammate([name, description, parameters], asynchronous) {
  const fields = structuredClone(parameters);
  const properties = fields.properties;
  if (!asynchronous) {
    properties.session.description = 'Which session they answer in. "chat" (default) continues their session for this chat. "task", "epic" or "project" continues the one they keep for the task, Epic or project this turn works on, subject to the current chat and access permissions. "fresh" is a one-shot with no history, for an unanchored second look.';
    return [name, description, fields];
  }
  const roster = description.match(/Local teammates: (.+?)\. They see only/);
  assert.ok(roster);
  assert.deepEqual(fields.required, ["teammate", "message"]);
  delete fields.required;
  properties.session.description = "Start only. Omit or use fresh for a new independent thread. Chat, task, epic or project reuses that scope, subject to the current chat and access permissions.";
  properties.action = { type: "string", enum: ["start", "wait", "inspect", "continue", "cancel"], description: "Default start. Wait for job_id, or for every pending job without one. Inspect or cancel by job_id. Continue by thread_id and message." };
  properties.wait = { type: "boolean", description: "Default false. True holds this turn until the reply, as ask_teammate did. Only when the person asks you to wait." };
  properties.job_id = { type: "string", description: "The job to wait for, inspect or cancel." };
  properties.thread_id = { type: "string", description: "The existing thread to continue." };
  return ["delegate_teammate", "Delegate work to a teammate. Start with teammate and message. Returns job_id and thread_id immediately, so you stay free while they work. The reply starts a new turn. They see only your message and their thread. Include the goal, facts and expected result. Local teammates: " + roster[1] + ".", fields];
}

export function nativeCards(given, asynchronous) {
  // Native adds list under the same filesystem-read permission. Check all
  // properties, required fields, descriptions and the order on the wire.
  const workspace = [], local = [];
  for (const card of given) {
    const [name] = card;
    if (Object.hasOwn(files, name)) {
      if (name === "read") local.push(files.list);
      local.push(files[name]);
    } else workspace.push(name === "ask_teammate" ? teammate(card, asynchronous) : card);
  }
  const byName = ([a], [b]) => a < b ? -1 : a > b ? 1 : 0;
  return [...workspace.sort(byName), ...local.sort(byName)];
}
