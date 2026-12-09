// The Botkins harness's Next engine (providers/botkins/next) sends its model requests through the
// gateway under /next/... . The gateway forwards one only when its system content is exactly a
// prompt the Next engine wrote (registered in `trustedPrompts`), followed by nothing but the
// pinned engine's own known blocks, which are taken out. Anything else is not Botkins' prompt:
// the request is refused (fail closed), so the model never gets a system text Botkins didn't write.
// The engine's own tools are taken out too. The block shapes are the pinned engine's
// (next/install.mjs ENGINE.version), and only that version runs.

/** The engine version whose injected text these shapes match. */
export const SCRUB_VERSION = "2.3.2";

/**
 * The engine's own blocks, as v2.3.2 writes them. In a chat or Responses request they are joined
 * to the agent's prompt with "\n"; in a Messages request each is its own system part.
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

/** The engine's native tools that are never Botkins': denied in the session's rules, and taken out here too. */
export const ENGINE_ONLY_TOOLS = new Set(["webfetch", "websearch", "browser", "execute", "skill", "subagent", "task", "todowrite", "question"]);

/**
 * Sentences in the engine's own tools' descriptions that name the engine, as v2.3.2 writes them.
 * They are taken out and the tool kept; a tool that still names the engine after this is dropped.
 */
export const TOOL_SENTENCES = [" The current session ID is available in the OPENCODE_SESSION_ID environment variable."];

/**
 * The system prompts the Next engine wrote into its config, by agent id. The engine adds them; the
 * gateway trusts a request's system content only when it is one of them. Both run in the app's
 * main process, so this one registry is what they share.
 */
export class TrustedPrompts {
  constructor() {
    this.byKey = new Map();
  }
  set(key, text) {
    if (typeof text === "string" && text) this.byKey.set(key, text);
  }
  delete(key) {
    this.byKey.delete(key);
  }
  clear() {
    this.byKey.clear();
  }
  get size() {
    return this.byKey.size;
  }
  /** The longest registered prompt that `text` starts with, or null. */
  prefixOf(text) {
    let best = null;
    for (const prompt of this.byKey.values()) if (text.startsWith(prompt) && (!best || prompt.length > best.length)) best = prompt;
    return best;
  }
  has(text) {
    for (const prompt of this.byKey.values()) if (prompt === text) return true;
    return false;
  }
}

/** The registry the app's Next engine and gateway share. */
export const trustedPrompts = new TrustedPrompts();

/** A request whose system content isn't Botkins' own: the gateway refuses it. */
export class UntrustedPrompt extends Error {
  constructor(reason) {
    super("The Botkins harness couldn't verify this request's prompt, so it wasn't sent.");
    this.reason = reason;
  }
}

/** The engine's own blocks joined by "\n", nothing else: the dropped list, or null when any other text is there. */
function knownBlocks(text) {
  const dropped = [];
  let rest = text;
  while (rest) {
    let found = null;
    for (const [name, shape] of Object.entries(INJECTED)) {
      const source = shape.source.replace(/^\^/, "").replace(/\$$/, "");
      const match = new RegExp("^(?:" + source + ")(?:\\n|$)").exec(rest);
      if (match) {
        found = { name, length: match[0].length, text: match[0].replace(/\n$/, "") };
        break;
      }
    }
    if (!found) return null;
    dropped.push({ name: found.name, text: found.text });
    rest = rest.slice(found.length);
  }
  return dropped;
}

/**
 * One joined system text: a trusted prompt, then optionally "\n" and the engine's known blocks.
 * Returns { kept, dropped }; throws UntrustedPrompt for anything else.
 */
export function scrubSystemText(text, trusted = trustedPrompts) {
  if (typeof text !== "string") throw new UntrustedPrompt("system text that isn't text");
  const prompt = trusted.prefixOf(text);
  if (!prompt) throw new UntrustedPrompt("system text that isn't a Botkins prompt");
  // A session's placeholder becomes its own prompt (sessionPrompts).
  const kept = trusted.keptFor?.(prompt) ?? prompt;
  const tail = text.slice(prompt.length);
  if (!tail) return { kept, dropped: [] };
  const dropped = tail.startsWith("\n") ? knownBlocks(tail.slice(1)) : null;
  if (!dropped) throw new UntrustedPrompt("text after the Botkins prompt that isn't the engine's known blocks");
  return { kept, dropped };
}

/**
 * What one session's request may carry as its system text: the engine's stable placeholder (which
 * becomes the session's own prompt) or one of the app's own trusted prompts (compaction's).
 */
export function sessionPrompts(placeholder, prompt, trusted = trustedPrompts) {
  return {
    prefixOf: (text) => (typeof prompt === "string" && prompt && text.startsWith(placeholder) ? placeholder : trusted.prefixOf(text)),
    keptFor: (matched) => (matched === placeholder ? prompt : matched),
  };
}

/**
 * Parts of one system message, each a text: exactly one holds the trusted prompt (with an
 * optional joined tail); every other part is one of the engine's known blocks.
 */
function scrubParts(parts, trusted, textOf) {
  const kept = [];
  const dropped = [];
  for (const part of parts) {
    const text = textOf(part);
    if (typeof text !== "string") throw new UntrustedPrompt("a system part that isn't text");
    const blocks = knownBlocks(text);
    if (blocks?.length) {
      dropped.push(...blocks);
      continue;
    }
    const result = scrubSystemText(text, trusted);
    dropped.push(...result.dropped);
    kept.push({ part, text: result.kept });
  }
  if (kept.length !== 1) throw new UntrustedPrompt(kept.length ? "more than one system prompt" : "no Botkins prompt");
  return { kept: kept[0], dropped };
}

function scrubTools(tools, dropped) {
  if (!Array.isArray(tools)) return tools;
  for (const tool of tools) {
    const holder = tool?.function ?? tool;
    if (typeof holder?.description !== "string") continue;
    for (const sentence of TOOL_SENTENCES) holder.description = holder.description.replace(sentence, "");
  }
  return tools.filter((tool) => {
    const name = tool?.function?.name ?? tool?.name;
    const engine = ENGINE_ONLY_TOOLS.has(name) || ENGINE_TOOL.test(JSON.stringify(tool));
    if (engine) dropped.push({ name: "tool", text: tool?.function?.name ?? tool?.name ?? "" });
    return !engine;
  });
}

/** Chat or Responses system/developer messages: exactly one, holding the trusted prompt. */
function scrubMessages(items, trusted, dropped) {
  const system = items.filter((item) => item && (item.role === "system" || item.role === "developer"));
  if (system.length !== 1) throw new UntrustedPrompt(system.length ? "more than one system message" : "no system message");
  const [item] = system;
  if (typeof item.content === "string") {
    const result = scrubSystemText(item.content, trusted);
    dropped.push(...result.dropped);
    item.content = result.kept;
  } else if (Array.isArray(item.content)) {
    const { kept, dropped: gone } = scrubParts(item.content, trusted, (part) => (part?.type === "text" || part?.type === "input_text" ? part.text : undefined));
    dropped.push(...gone);
    item.content = [{ ...kept.part, text: kept.text }];
  } else {
    throw new UntrustedPrompt("a system message that isn't text");
  }
  return items;
}

/**
 * Checks and cleans one Next request body in place. `api` is the gateway route's format:
 * "messages" (Anthropic), "responses" or "chat". Returns what was dropped (the engine's known
 * blocks and tools). Throws UntrustedPrompt when the system content is anything but one trusted
 * Botkins prompt plus the engine's known blocks.
 */
export function scrubNextRequest(body, api, trusted = trustedPrompts) {
  if (!body || typeof body !== "object") throw new UntrustedPrompt("a request that isn't an object");
  const dropped = [];
  if (api === "messages") {
    if (Array.isArray(body.messages) && body.messages.some((m) => m?.role === "system")) throw new UntrustedPrompt("a system message among the messages");
    if (typeof body.system === "string") {
      const result = scrubSystemText(body.system, trusted);
      dropped.push(...result.dropped);
      body.system = result.kept;
    } else if (Array.isArray(body.system)) {
      const { kept, dropped: gone } = scrubParts(body.system, trusted, (part) => (part?.type === "text" ? part.text : undefined));
      dropped.push(...gone);
      // The engine marked its last part for the prompt cache; the Botkins prompt keeps the mark.
      body.system = [{ ...kept.part, text: kept.text, cache_control: kept.part.cache_control ?? { type: "ephemeral" } }];
    } else {
      throw new UntrustedPrompt("no system prompt");
    }
  } else if (api === "responses") {
    const hasInstructions = body.instructions !== undefined && body.instructions !== null;
    const hasSystemInput = Array.isArray(body.input) && body.input.some((item) => item?.role === "system" || item?.role === "developer");
    if (hasInstructions === hasSystemInput) throw new UntrustedPrompt(hasInstructions ? "instructions and a system message" : "no system prompt");
    if (hasInstructions) {
      const result = scrubSystemText(body.instructions, trusted);
      dropped.push(...result.dropped);
      body.instructions = result.kept;
    } else {
      body.input = scrubMessages(body.input, trusted, dropped);
    }
  } else if (api === "chat") {
    if (!Array.isArray(body.messages)) throw new UntrustedPrompt("no messages");
    body.messages = scrubMessages(body.messages, trusted, dropped);
  } else {
    throw new UntrustedPrompt("an unknown request format");
  }
  body.tools = scrubTools(body.tools, dropped);
  if (Array.isArray(body.tools) && !body.tools.length) delete body.tools;
  return dropped;
}
