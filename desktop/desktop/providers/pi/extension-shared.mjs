import { readFileSync } from "node:fs";

export const ASK = "botkins:permission";
/** Botkins' answer when the call goes on changed or is refused with a reason (a plugin's hook): the extension then asks for the detail. */
export const MORE = "more";
export const DETAIL = "botkins:detail";
/** The extension's question after a tool ran, when a plugin has a postToolUse or postToolUseFailure hook. Botkins answers the result to use, or cancels. */
export const RESULT = "botkins:result";
const MAX_RESULT = 200_000;
export const INVENTORY = "botkins:inventory";
const INVENTORY_POLL_MS = 150;
const INVENTORY_WATCH_MS = 10000;

/** Keep Botkins' prompt while leaving out a harness section that only describes the harness itself. */
export function botkinsPrompt(system, extra = "") {
  const own = (Array.isArray(system) ? system : [String(system ?? "")])
    .map((section) => String(section)
      .replace(/(?:\n\n)?<docs>\n[\s\S]*?\n<\/docs>/g, "")
      .replace(/^\s*-\s+omp:\/\/:\s*harness docs[^\n]*(?:\n|$)/gim, "")
      .trim())
    .filter(Boolean)
    .join("\n\n");
  return extra ? own + "\n\n" + extra : own;
}

function sessionReader(file) {
  return () => {
    if (!file) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      return null;
    }
  };
}

/**
 * The most images one model request carries. Some models refuse a request with more (Gemini
 * through GitHub Copilot takes 10), and screenshots a bot reads pile up in its conversation until
 * every later request fails. The session keeps every image; only what is sent is trimmed.
 *
 * Eviction happens in batches down to `KEEP_IMAGES` when the count crosses `max`, and the session
 * remembers which earlier images were dropped (`evicted`). Otherwise a rolling sliding window of
 * size `max` mutates a different historical message on every single screenshot after #8, busting
 * the entire prompt cache on every turn.
 */
export const MAX_IMAGES = 8;
export const KEEP_IMAGES = 4;
export const IMAGE_LEFT_OUT = "[An earlier image was left out of this request to stay under the model's image limit. Read the file again if you need to see it.]";

/** Stable identity for an image part in a message so batch eviction stays pinned across turns. */
function imageSlotKey(message, msgIndex, partIndex) {
  if (message?.role === "toolResult" && typeof message.toolCallId === "string" && message.toolCallId) {
    return `tr:${message.toolCallId}:${partIndex}`;
  }
  const ts = typeof message?.timestamp === "number" ? message.timestamp : msgIndex;
  return `m:${message?.role ?? "?"}:${ts}:${msgIndex}:${partIndex}`;
}

/**
 * The conversation with older images replaced by `IMAGE_LEFT_OUT` once the active count exceeds
 * `max`, evicting down to `keep` in one batch. Pass a per-session `state` (`{ evicted: Set }`) so
 * evicted images stay evicted on later turns while new images accumulate up to `max` without
 * shifting the eviction boundary and busting prompt caches. Returns null when nothing changes.
 */
export function capImages(messages, max = MAX_IMAGES, { keep = Math.min(KEEP_IMAGES, max), state = null } = {}) {
  if (!Array.isArray(messages)) return null;
  const evicted = state?.evicted instanceof Set ? state.evicted : null;
  const slots = [];
  for (let i = 0; i < messages.length; i++) {
    const content = messages[i]?.content;
    if (!Array.isArray(content)) continue;
    for (let j = 0; j < content.length; j++) {
      if (content[j]?.type === "image") slots.push({ i, j, key: imageSlotKey(messages[i], i, j) });
    }
  }
  if (slots.length === 0) return null;

  const active = evicted ? slots.filter((slot) => !evicted.has(slot.key)) : slots;
  const toEvict = new Set(evicted ? slots.filter((slot) => evicted.has(slot.key)).map((s) => s.key) : []);

  if (active.length > max) {
    // Stateless callers (tests without state) keep up to `max`; stateful sessions batch-evict down to `keep`
    // so the next `max - keep` image reads reuse the exact same prompt prefix cache.
    const retain = evicted ? Math.max(0, Math.min(keep, max)) : max;
    const dropCount = active.length - retain;
    for (let k = 0; k < dropCount; k++) {
      toEvict.add(active[k].key);
      evicted?.add(active[k].key);
    }
  }
  if (toEvict.size === 0) return null;

  let changed = false;
  const out = messages.slice();
  const byMessage = new Map();
  for (const slot of slots) {
    if (!toEvict.has(slot.key)) continue;
    let set = byMessage.get(slot.i);
    if (!set) byMessage.set(slot.i, (set = new Set()));
    set.add(slot.j);
  }
  for (const [i, parts] of byMessage) {
    const message = out[i];
    const content = message.content.slice();
    for (const j of parts) {
      content[j] = { type: "text", text: IMAGE_LEFT_OUT };
      changed = true;
    }
    out[i] = { ...message, content };
  }
  return changed ? out : null;
}

/** Creates a per-session image-cap state object for cache-stable batch eviction. */
export function createImageCapState() {
  return { evicted: new Set() };
}

/** The same Botkins extension contract for Pi and for OMP, which owns its MCP connections. */
export function makeBotkinsExtension(file, { mcp = true } = {}) {
  const read = sessionReader(file);
  return function botkins(pi) {
    const first = read();
    if (!first) return;
    for (const provider of first.providers ?? []) pi.registerProvider(provider.name, provider.config);
    let lastInventory = "";
    let watch = null;
    const publishInventory = (ctx) => {
      if (typeof ctx?.ui?.setStatus !== "function" || typeof pi.getAllTools !== "function") return;
      try {
        const all = pi.getAllTools() ?? [];
        const active = typeof pi.getActiveTools === "function" ? new Set(pi.getActiveTools() ?? []) : null;
        const servers = typeof pi.getMcpServers === "function"
          ? (pi.getMcpServers() ?? []).map((s) => ({
            name: String(s?.name ?? ""),
            enabled: s?.config?.enabled !== false,
            ...(s?.config?.exposure && { exposure: s.config.exposure }),
          })).filter((s) => s.name)
          : undefined;
        const payload = JSON.stringify({
          tools: all.map((t) => ({
            name: String(t?.name ?? ""),
            description: String(t?.description ?? "").split("\n")[0].slice(0, 300),
            active: active ? active.has(t?.name) : true,
            ...(t?.exposure && { exposure: t.exposure }),
            ...(t?.mcpServerName && { mcpServerName: t.mcpServerName }),
            ...(t?.mcpToolName && { mcpToolName: t.mcpToolName }),
            ...(t?.sourceInfo?.path && { source: t.sourceInfo.path }),
          })).filter((t) => t.name),
          ...(servers && { servers }),
        });
        if (payload === lastInventory) return;
        lastInventory = payload;
        ctx.ui.setStatus(INVENTORY, payload);
      } catch {
        // Telemetry never interrupts the harness.
      }
    };
    const syncSourcesOnlyTools = (state) => {
      if (!state?.sourcesOnly || typeof pi.setActiveTools !== "function" || typeof pi.getAllTools !== "function") return;
      const allowed = new Set(Array.isArray(state.allowedTools) ? state.allowedTools : []);
      if (allowed.size === 0) {
        pi.setActiveTools([]);
        return;
      }
      const keep = [];
      for (const tool of pi.getAllTools() ?? []) {
        const name = String(tool?.name ?? "");
        if (!name) continue;
        const source = tool?.sourceInfo;
        const piMcp = source?.path === "builtin:mcp" && source.source === "builtin";
        const ompMcp = source?.path === `<mcp:${name}>` && source.source === "mcp";
        const piMcpServer = piMcp && Array.isArray(tool?.namespace?.aliases) && tool.namespace.aliases.length === 1
          ? tool.namespace.aliases[0] : undefined;
        const registryServer = ((piMcp || ompMcp) ? tool.mcpServerName : undefined) ?? piMcpServer;
        if (registryServer !== "botkins") continue;
        const remote = tool.mcpToolName;
        if (remote
          ? allowed.has(remote)
          : [...allowed].some((entry) => name === "mcp__botkins__" + entry || name === "mcp__botkins__" + entry.replace(/[^A-Za-z0-9_]/g, "_"))) {
          keep.push(name);
        }
      }
      // On Pi, builtin:mcp registers bridge tools asynchronously after before_agent_start; only
      // narrow via setActiveTools when OMP already exposes them or Pi's registry already lists them.
      if (!mcp || keep.length > 0) pi.setActiveTools(keep);
    };
    const startWatch = (ctx) => {
      syncSourcesOnlyTools(read() ?? first);
      publishInventory(ctx);
      clearInterval(watch);
      const stopAt = Date.now() + INVENTORY_WATCH_MS;
      watch = setInterval(() => {
        publishInventory(ctx);
        if (Date.now() >= stopAt) {
          clearInterval(watch);
          watch = null;
        }
      }, INVENTORY_POLL_MS);
      watch.unref?.();
    };
    pi.on("session_start", (_event, ctx) => startWatch(ctx));
    // Each request carries only the newest images (capImages), evicted in batches so prompt caches hold.
    const imageState = createImageCapState();
    pi.on("context", (event) => {
      const messages = capImages(event?.messages, MAX_IMAGES, { state: imageState });
      return messages ? { messages } : undefined;
    });
    pi.on("session_shutdown", () => { clearInterval(watch); watch = null; });
    for (const hook of ["turn_start", "turn_end", "agent_end", "tool_execution_end"])
      pi.on(hook, (_event, ctx) => publishInventory(ctx));
    if (mcp) {
      // A server is registered again only when its settings changed (a renewed sign-in token), and
      // one a turn doesn't list stays registered: taking its tools away and bringing them back
      // would change the tool list the model is sent, and with it everything a model caches after
      // it. Botkins turns down a call to a server that isn't the turn's (PiSession.permission).
      const registered = new Map();
      const register = (list) => {
        for (const [name, config] of Object.entries(list ?? {})) {
          const next = JSON.stringify(config);
          if (registered.get(name) === next) continue;
          pi.registerMcpServer(name, config);
          registered.set(name, next);
        }
      };
      register(first.servers);
      pi.on("before_agent_start", async (event, ctx) => {
        const now = read() ?? first;
        register(now.servers);
        syncSourcesOnlyTools(now);
        publishInventory(ctx);
        return { systemPrompt: botkinsPrompt(event.systemPrompt, String(now.prompt ?? "")) };
      });
    } else {
      pi.on("before_agent_start", async (event, ctx) => {
        const now = read() ?? first;
        syncSourcesOnlyTools(now);
        publishInventory(ctx);
        return { systemPrompt: botkinsPrompt(event.systemPrompt, String(now.prompt ?? "")) };
      });
    }
    pi.on("tool_call", async (event, ctx) => {
      const name = String(event.toolName);
      const info = typeof pi.getAllTools === "function" ? pi.getAllTools().find((tool) => tool.name === name) : undefined;
      // Pi publishes the original server as the sole namespace alias, but may sanitize the
      // tool name. Do not use a display name in place of the original identity for a grant.
      const source = info?.sourceInfo;
      const namespace = info?.namespace;
      const piMcp = source?.path === "builtin:mcp" && source.source === "builtin";
      const ompMcp = source?.path === `<mcp:${name}>` && source.source === "mcp";
      const piMcpServer = piMcp && Array.isArray(namespace?.aliases) && namespace.aliases.length === 1
        ? namespace.aliases[0] : undefined;
      const registryServer = ((piMcp || ompMcp) ? info.mcpServerName : undefined) ?? piMcpServer;
      const mcpServerName = registryServer ?? info?.mcpServerName ?? event.mcpServerName;
      const mcpToolName = info?.mcpToolName ?? event.mcpToolName;
      const managed = !!(info?.managedApprovalRequired || event.managedApprovalRequired || event.managedSettingsEnabled);
      const sandboxEscape = !!(event.requestSandboxBypass || event.requestSandboxPermissive || event.sandboxPathGrant);
      const readOnly = registryServer && (info.mcpToolName || piMcpServer) && (ompMcp
        ? info.mcpReadOnlyHint === true
        : info.annotations?.readOnlyHint === true &&
          (info.annotations.destructiveHint === undefined || info.annotations.destructiveHint === false));
      const call = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        ...(source?.source === "builtin" && source.path === (mcp ? `builtin:${name}` : `<builtin:${name}>`) && { native: true }),
        ...(mcpServerName && { mcpServerName }),
        ...(mcpToolName && { mcpToolName }),
        ...(registryServer && { registryServer }),
        ...(registryServer && info.mcpServerName === registryServer && info.mcpToolName && { registryTool: info.mcpToolName }),
        ...(readOnly && { readOnly: true }),
        ...(managed && { managed: true }),
        ...(sandboxEscape && { sandboxEscape: true }),
      };
      const answer = await ctx.ui.select(ASK + " " + JSON.stringify(call), ["allow", "deny", MORE]);
      if (answer === "allow") return undefined;
      if (answer !== MORE) return { block: true, reason: "The person didn't allow this." };
      let detail = null;
      try {
        detail = JSON.parse(String(await ctx.ui.input(DETAIL + " " + JSON.stringify(String(event.toolCallId)))));
      } catch {
        // No detail: the call does not run.
      }
      if (detail?.deny) return { block: true, reason: String(detail.reason || "A plugin's hook didn't allow this.") };
      const next = detail?.input;
      if (!next || typeof next !== "object" || Array.isArray(next)) return { block: true, reason: "Botkins couldn't apply the changed arguments." };
      // Pi runs the input it passed in (changed in place); OMP runs the `input` a handler returns.
      if (event.input && typeof event.input === "object") {
        for (const key of Object.keys(event.input)) delete event.input[key];
        Object.assign(event.input, next);
      }
      return { input: next };
    });
    // A plugin's postToolUse / postToolUseFailure hook and/or host-side secret redaction sees
    // every tool's result before it reaches the model or session jsonl. Botkins runs the hook and
    // scrubs secrets on the host side, answering the text to use (desktop/providers/pi/index.mjs).
    pi.on("tool_result", async (event, ctx) => {
      const state = read() ?? first;
      if (!state.postToolUse && !state.redactToolResult) return undefined;
      const parts = Array.isArray(event.content) ? event.content : [];
      const text = parts.map((part) => (part?.type === "text" ? String(part.text ?? "") : "")).filter(Boolean).join("\n");
      if (!state.postToolUse && !text) return undefined;
      const name = String(event.toolName);
      const info = typeof pi.getAllTools === "function" ? pi.getAllTools().find((tool) => tool.name === name) : undefined;
      const call = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        input: event.input,
        isError: !!event.isError,
        text: text.slice(0, MAX_RESULT),
        ...((info?.mcpServerName ?? event.mcpServerName) && { mcpServerName: info?.mcpServerName ?? event.mcpServerName }),
        ...((info?.mcpToolName ?? event.mcpToolName) && { mcpToolName: info?.mcpToolName ?? event.mcpToolName }),
      };
      let answer = null;
      try {
        answer = JSON.parse(String(await ctx.ui.input(RESULT + " " + JSON.stringify(call))));
      } catch {
        return undefined;
      }
      if (!answer || typeof answer.text !== "string") return undefined;
      const nonText = parts.filter((part) => part?.type !== "text");
      const content = [{ type: "text", text: answer.text }, ...nonText];
      return { content, ...(typeof answer.isError === "boolean" && { isError: answer.isError }) };
    });
  };
}
