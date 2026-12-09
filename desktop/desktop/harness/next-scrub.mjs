// The Botkins harness's Next engine (providers/botkins/next) sends its model requests through the
// gateway under /next/<scope>/... . Before they go on, the gateway takes out everything the engine
// adds to the system prompt and tools on its own, so the model sees only Botkins' prompt and
// Botkins' tools. The shapes are the pinned engine's (next/install.mjs ENGINE.version) and are
// tested one by one; anything else after the Botkins prompt is logged and dropped (fail closed).

/** The engine version whose injected text these shapes match. */
export const SCRUB_VERSION = "2.3.2";

/** Where every Botkins harness prompt starts (providers/botkins/prompt.mjs). */
export const BOTKINS_PROMPT_START = "You are an AI agent running inside the Botkins harness";

/**
 * The engine's own blocks, as v2.3.2 writes them. In a chat or Responses request they are joined
 * to the Botkins prompt with "\n"; in a Messages request each is its own system part.
 *   identity   opencode.prompt.identity: "# Your Model", Name, Provider ID, Model ID.
 *   env        the environment block: date, <env> with folders, git, platform and temp folder.
 *   worktree   opencode.tools' worktree hint.
 */
export const INJECTED = {
  identity: /^# Your Model\n- Name: [^\n]*\n- Provider ID: [^\n]*\n- Model ID: [^\n]*$/,
  env: /^Today's date: [^\n]*\n\nHere is some useful information about the environment you are running in:\n<env>\n(?: {2}[^\n]*\n)*?<\/env>$/,
  worktree: /^When you create a worktree outside the current working directory and intend to use it as your primary working directory, consider using `execute` to call `tools\.opencode\.session_move` and make the worktree the session's working directory\.$/,
};

/** The engine's own tool names that reach the model: none of them is Botkins'. */
const ENGINE_TOOL = /opencode/i;

/**
 * Sentences in the engine's own tools' descriptions that name the engine, as v2.3.2 writes them.
 * They are taken out and the tool kept; a tool that still names the engine after this is dropped.
 */
export const TOOL_SENTENCES = [" The current session ID is available in the OPENCODE_SESSION_ID environment variable."];

/**
 * Splits a joined system text into the Botkins prompt and what the engine added after it. The
 * engine appends its blocks after the agent's prompt, each starting on a new line; the Botkins
 * prompt itself never contains these openings.
 */
const TAIL_START = /\n(?=# Your Model\n- Name: |Today's date: [^\n]*\n\nHere is some useful information about the environment|When you create a worktree outside the current working directory)/;

/** Returns { kept, dropped }: the Botkins prompt, and each engine block (named) or unknown text dropped. */
export function scrubSystemText(text) {
  if (typeof text !== "string") return { kept: text, dropped: [] };
  const index = text.search(TAIL_START);
  if (index < 0) return { kept: text, dropped: [] };
  const kept = text.slice(0, index);
  return { kept, dropped: classify(text.slice(index + 1)) };
}

/** Names each engine block in a tail; text that is none of them is "unknown". */
function classify(tail) {
  const dropped = [];
  let rest = tail;
  while (rest) {
    let matched = false;
    for (const [name, shape] of Object.entries(INJECTED)) {
      const source = shape.source.replace(/^\^/, "").replace(/\$$/, "");
      const found = new RegExp("^(?:" + source + ")(?:\\n|$)").exec(rest);
      if (found) {
        dropped.push({ name, text: found[0].replace(/\n$/, "") });
        rest = rest.slice(found[0].length);
        matched = true;
        break;
      }
    }
    if (!matched) {
      dropped.push({ name: "unknown", text: rest });
      break;
    }
  }
  return dropped;
}

/** A Messages system part's text: either an engine block, or Botkins' prompt (with any engine tail). */
function scrubPart(text) {
  for (const [name, shape] of Object.entries(INJECTED)) if (shape.test(text)) return { kept: null, dropped: [{ name, text }] };
  if (text.startsWith(BOTKINS_PROMPT_START)) return scrubSystemText(text);
  return { kept: null, dropped: [{ name: "unknown", text }] };
}

function scrubTools(tools, dropped) {
  if (!Array.isArray(tools)) return tools;
  for (const tool of tools) {
    const holder = tool?.function ?? tool;
    if (typeof holder?.description !== "string") continue;
    for (const sentence of TOOL_SENTENCES) holder.description = holder.description.replace(sentence, "");
  }
  return tools.filter((tool) => {
    const engine = ENGINE_TOOL.test(JSON.stringify(tool));
    if (engine) dropped.push({ name: "tool", text: tool?.function?.name ?? tool?.name ?? "" });
    return !engine;
  });
}

function scrubText(value, dropped) {
  const { kept, dropped: gone } = scrubSystemText(value);
  dropped.push(...gone);
  return kept;
}

/**
 * Cleans one Next request body in place and returns what was dropped. `api` is the gateway route's
 * format: "messages" (Anthropic), "responses" or "chat".
 *   - System text: the engine's blocks and anything after the Botkins prompt are dropped; a system
 *     message that isn't the Botkins prompt at all is dropped too.
 *   - Tools: any tool whose name, namespace or description names the engine is dropped.
 */
export function scrubNextRequest(body, api) {
  const dropped = [];
  if (!body || typeof body !== "object") return dropped;
  if (api === "messages") {
    if (typeof body.system === "string") body.system = scrubText(body.system, dropped);
    else if (Array.isArray(body.system)) {
      const parts = [];
      for (const part of body.system) {
        if (part?.type !== "text" || typeof part.text !== "string") {
          dropped.push({ name: "unknown", text: JSON.stringify(part) });
          continue;
        }
        const { kept, dropped: gone } = scrubPart(part.text);
        dropped.push(...gone);
        if (kept) parts.push({ ...part, text: kept });
      }
      // The engine marked its last part for the prompt cache; the Botkins prompt keeps one.
      if (parts.length && !parts.some((part) => part.cache_control)) parts[parts.length - 1] = { ...parts[parts.length - 1], cache_control: { type: "ephemeral" } };
      body.system = parts;
    }
  } else if (api === "responses") {
    if (typeof body.instructions === "string") body.instructions = scrubText(body.instructions, dropped);
    if (Array.isArray(body.input)) body.input = body.input.filter((item) => keepSystemMessage(item, dropped));
  } else if (Array.isArray(body.messages)) {
    body.messages = body.messages.filter((item) => keepSystemMessage(item, dropped));
  }
  body.tools = scrubTools(body.tools, dropped);
  if (Array.isArray(body.tools) && !body.tools.length) delete body.tools;
  return dropped;
}

/** Cleans a chat or Responses system/developer message in place; false drops it whole. */
function keepSystemMessage(item, dropped) {
  if (!item || (item.role !== "system" && item.role !== "developer")) return true;
  if (typeof item.content === "string") {
    if (!item.content.startsWith(BOTKINS_PROMPT_START)) {
      dropped.push({ name: "unknown", text: item.content });
      return false;
    }
    item.content = scrubText(item.content, dropped);
    return true;
  }
  if (Array.isArray(item.content)) {
    const parts = [];
    for (const part of item.content) {
      const text = part?.text;
      if (typeof text !== "string") {
        dropped.push({ name: "unknown", text: JSON.stringify(part) });
        continue;
      }
      const { kept, dropped: gone } = scrubPart(text);
      dropped.push(...gone);
      if (kept) parts.push({ ...part, text: kept });
    }
    item.content = parts;
    return parts.length > 0;
  }
  dropped.push({ name: "unknown", text: JSON.stringify(item.content) });
  return false;
}
