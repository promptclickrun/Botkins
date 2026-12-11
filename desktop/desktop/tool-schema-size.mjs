// How much of a model request is tool schemas the model gets in full ("prompt-size-v1"). Measured
// once per turn, on the first model request that really goes out: by the Botkins harness host from
// the assembled provider payload (providers/botkins/capabilities/timing.capability.mjs), and on the
// Claude gateway from the body it sends after marking tools `defer_loading` (harness/claude-defer.mjs).
// No imports: the harness host process loads it too.

/** Characters per token for the estimate: a JSON schema runs about four characters a token. */
export const SCHEMA_CHARS_PER_TOKEN = 4;

const SUBAGENT_TOOL_RE = /(?:^|__|:|_|-)(?:subagent_[a-z0-9_]+)$/i;

/** The tool's wire name across Anthropic, OpenAI chat/responses, and Google schemas. */
export function toolNameOf(tool) {
  if (!tool || typeof tool !== "object") return "";
  const raw = typeof tool.name === "string" ? tool.name : typeof tool.function?.name === "string" ? tool.function.name : "";
  return raw.trim();
}

/** Whether a tool name is one of Botkins' subagent_* tools (with or without MCP/bridge prefix). */
export function isSubagentToolName(name) {
  return typeof name === "string" && SUBAGENT_TOOL_RE.test(name.trim());
}

/**
 * The tool schemas a request's `tools` carry in full: every entry but those marked
 * `defer_loading: true` (the model sees only their names until tool_search loads them). Works on
 * any provider's tool shape (Anthropic, OpenAI chat or responses, Google). Returns
 * { tools, chars, tokens } with `tokens` an estimate, or null when the request has no tool list.
 */
export function requestToolSchema(tools) {
  if (!Array.isArray(tools)) return null;
  let count = 0;
  let chars = 0;
  for (const tool of tools) {
    if (!tool || typeof tool !== "object" || tool.defer_loading === true) continue;
    count++;
    chars += JSON.stringify(tool).length;
  }
  return { tools: count, chars, tokens: Math.round(chars / SCHEMA_CHARS_PER_TOKEN) };
}

/** The tools list of a provider payload: `tools`, or Google's `config.tools` / function declarations. */
export function payloadTools(payload) {
  if (!payload || typeof payload !== "object") return null;
  if (Array.isArray(payload.tools)) {
    // Google nests declarations: [{ functionDeclarations: [...] }].
    const nested = payload.tools.flatMap((t) => (Array.isArray(t?.functionDeclarations) ? t.functionDeclarations : []));
    return nested.length ? nested : payload.tools;
  }
  const config = payload.config ?? payload.generationConfig;
  if (Array.isArray(config?.tools)) return payloadTools({ tools: config.tools });
  return null;
}

/** A measure as the workspace keeps it on a run, or null when it isn't one. */
export function toolSchemaField(value) {
  if (!value || typeof value !== "object") return null;
  const { tools, chars, tokens } = value;
  if (![tools, chars, tokens].every((n) => Number.isInteger(n) && n >= 0)) return null;
  return { tools, chars, tokens };
}

function extractTextBlocks(value) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value.map(extractTextBlocks).filter(Boolean).join("\n");
  }
  if (!value || typeof value !== "object") return "";
  if (typeof value.text === "string") return value.text;
  if (Array.isArray(value.parts)) return extractTextBlocks(value.parts);
  if (typeof value.content === "string" || Array.isArray(value.content)) return extractTextBlocks(value.content);
  return "";
}

/** Extracts system/developer instructions from Anthropic, OpenAI chat/responses, or Google payloads. */
export function payloadSystemText(payload) {
  if (!payload || typeof payload !== "object") return "";
  const parts = [];
  if (payload.system !== undefined) {
    const text = extractTextBlocks(payload.system);
    if (text) parts.push(text);
  }
  if (typeof payload.instructions === "string" && payload.instructions) {
    parts.push(payload.instructions);
  }
  const sysInst = payload.systemInstruction ?? payload.config?.systemInstruction ?? payload.generationConfig?.systemInstruction;
  if (sysInst !== undefined) {
    const text = extractTextBlocks(sysInst);
    if (text) parts.push(text);
  }
  const list = Array.isArray(payload.messages) ? payload.messages : Array.isArray(payload.input) ? payload.input : null;
  if (list) {
    for (const item of list) {
      if (item && (item.role === "system" || item.role === "developer")) {
        const text = extractTextBlocks(item.content);
        if (text) parts.push(text);
      }
    }
  }
  return parts.join("\n\n");
}

/** Counts non-system conversation items in a request payload when present. */
export function payloadMessageCount(payload) {
  if (!payload || typeof payload !== "object") return undefined;
  if (Array.isArray(payload.messages)) {
    return payload.messages.filter((m) => m && m.role !== "system" && m.role !== "developer").length;
  }
  if (Array.isArray(payload.input)) {
    return payload.input.filter((m) => m && m.role !== "system" && m.role !== "developer").length;
  }
  if (Array.isArray(payload.contents)) {
    return payload.contents.length;
  }
  return undefined;
}

/**
 * Splits the `## Subagents` prompt section out of `systemText` without double-counting.
 * Continues through subsections (`### `) and list items (`- `, `* `, `1. `), stopping at the next
 * top-level heading, XML block tag, or unrelated paragraph after a blank line.
 */
export function splitSubagentsPromptSection(systemText) {
  if (typeof systemText !== "string" || !systemText) {
    return { subagentSection: "", systemWithoutSubagents: "", hasSubagentsSection: false };
  }
  const match = /^## Subagents[ \t]*(?:\r?\n|$)/m.exec(systemText);
  if (!match) {
    return { subagentSection: "", systemWithoutSubagents: systemText, hasSubagentsSection: false };
  }
  const start = match.index;
  const afterHeading = start + match[0].length;
  const lines = systemText.slice(afterHeading).split(/(\r?\n)/);
  let offset = afterHeading;
  let end = afterHeading;
  for (let i = 0; i < lines.length; i += 2) {
    const line = lines[i] ?? "";
    const newline = lines[i + 1] ?? "";
    const trimmed = line.trim();
    if (!trimmed) {
      // Inspect next non-empty line to see whether it continues the subagents section.
      let nextLine = "";
      for (let j = i + 2; j < lines.length; j += 2) {
        if ((lines[j] ?? "").trim()) {
          nextLine = lines[j];
          break;
        }
      }
      if (!nextLine || /^(?:###[ \t]|[-*][ \t]|\d+\.[ \t])/.test(nextLine.trimStart())) {
        offset += line.length + newline.length;
        if (nextLine) end = offset;
        continue;
      }
      break;
    }
    if (/^(?:#{1,2}[ \t]|<[A-Za-z_])/.test(trimmed)) break;
    offset += line.length + newline.length;
    end = offset;
  }
  const subagentSection = systemText.slice(start, end);
  const systemWithoutSubagents = systemText.slice(0, start) + systemText.slice(end);
  return { subagentSection, systemWithoutSubagents, hasSubagentsSection: true };
}

/** Extracts registered custom/subagent definitions sent on a request payload or spec, if any. */
export function payloadCustomAgents(source) {
  if (!source || typeof source !== "object") return { count: 0, chars: 0 };
  const raw = source.customAgents ?? source.subagents ?? source.agents;
  if (Array.isArray(raw)) {
    const valid = raw.filter((item) => item && (typeof item === "object" || typeof item === "string"));
    let chars = 0;
    for (const item of valid) chars += typeof item === "string" ? item.length : JSON.stringify(item).length;
    return { count: valid.length, chars };
  }
  if (raw && typeof raw === "object") {
    const entries = Object.entries(raw).filter(([, value]) => value && (typeof value === "object" || typeof value === "string"));
    let chars = 0;
    for (const [key, value] of entries) chars += key.length + (typeof value === "string" ? value.length : JSON.stringify(value).length);
    return { count: entries.length, chars };
  }
  return { count: 0, chars: 0 };
}

const toTokens = (chars) => Math.max(0, Math.round((chars || 0) / SCHEMA_CHARS_PER_TOKEN));

/**
 * Estimates non-overlapping token counts for System prompt, Tool definitions, and Subagent
 * definitions on one outgoing provider payload:
 *   - Subagent definitions: `## Subagents` prompt section + active `subagent_*` tool schemas +
 *     any registered custom/subagent definitions (`subagentCount` when applicable).
 *   - Tool definitions: all other active non-deferred tool schemas (excluding `subagent_*`) + `toolCount`.
 *   - System prompt: system/developer instructions minus the `## Subagents` section.
 */
export function requestContextBreakdown(payload, extra = {}) {
  const toolsList = Array.isArray(extra.tools) ? extra.tools : payloadTools(payload);
  const loadedTools = extra.loadedTools instanceof Set ? extra.loadedTools : null;
  const sysText = typeof extra.systemText === "string" ? extra.systemText : payloadSystemText(payload);
  const custom = extra.customAgents !== undefined ? payloadCustomAgents({ customAgents: extra.customAgents }) : payloadCustomAgents(payload);
  const hasTools = Array.isArray(toolsList);

  if (!sysText && !hasTools && custom.count === 0) return null;

  const { subagentSection } = splitSubagentsPromptSection(sysText);
  const subagentPromptChars = subagentSection.length;
  const systemChars = Math.max(0, sysText.length - subagentPromptChars);

  let toolCount = 0;
  let toolChars = 0;
  let subagentToolChars = 0;
  if (hasTools) {
    for (const tool of toolsList) {
      if (!tool || typeof tool !== "object") continue;
      const name = toolNameOf(tool);
      if (tool.defer_loading === true && (!loadedTools || !loadedTools.has(name))) continue;
      const len = JSON.stringify(tool).length;
      if (isSubagentToolName(name)) {
        subagentToolChars += len;
      } else {
        toolCount++;
        toolChars += len;
      }
    }
  }

  const subagentPrompt = toTokens(subagentPromptChars);
  const subagentTools = toTokens(subagentToolChars);
  const subagentCustom = toTokens(custom.chars);
  const subagents = toTokens(subagentPromptChars + subagentToolChars + custom.chars);
  const subagentCount = custom.count > 0 ? custom.count : Number.isInteger(extra.subagentCount) && extra.subagentCount > 0 ? extra.subagentCount : undefined;
  const messagesLength = Number.isInteger(extra.messagesLength) && extra.messagesLength >= 0 ? extra.messagesLength : payloadMessageCount(payload);

  return {
    system: toTokens(systemChars),
    tools: toTokens(toolChars),
    subagents,
    subagentPrompt,
    subagentTools,
    subagentCustom,
    ...(hasTools && { toolCount }),
    ...(subagentCount !== undefined && { subagentCount }),
    ...(messagesLength !== undefined && { messagesLength }),
  };
}

/** Estimates non-overlapping System/Tools/Subagents tokens from a Workspace session spec. */
export function specContextBreakdown(spec) {
  if (!spec || typeof spec !== "object") return null;
  const systemText = [spec.instructions, spec.context].filter((part) => typeof part === "string" && part).join("\n\n");
  const tools = Array.isArray(spec.tools)
    ? spec.tools
        .filter((tool) => tool && typeof tool === "object" && tool.defer !== true)
        .map(({ name, description, parameters }) => ({ name, description: description ?? "", parameters: parameters ?? {} }))
    : null;
  const custom = payloadCustomAgents(spec);
  return requestContextBreakdown(null, {
    systemText,
    ...(tools && { tools }),
    ...(custom.count > 0 && { customAgents: spec.customAgents ?? spec.subagents ?? spec.agents }),
  });
}

/**
 * Resolves 4-way context buckets against `currentTokens`.
 * Conversation gets `Math.max(0, currentTokens - (system + tools + subagents))`.
 * If estimated overhead exceeds `currentTokens`, overhead buckets are clamped proportionally
 * with largest-remainder rounding so all 4 buckets always sum to `currentTokens`.
 */
export function resolveContextBreakdown({ currentTokens, system = 0, tools = 0, subagents = 0, toolCount, subagentCount, messagesLength }) {
  const total = Number.isFinite(currentTokens) && currentTokens > 0 ? Math.round(currentTokens) : 0;
  let s = Number.isFinite(system) && system > 0 ? Math.round(system) : 0;
  let t = Number.isFinite(tools) && tools > 0 ? Math.round(tools) : 0;
  let a = Number.isFinite(subagents) && subagents > 0 ? Math.round(subagents) : 0;
  const overhead = s + t + a;
  let conversation = 0;

  if (total === 0) {
    s = 0;
    t = 0;
    a = 0;
    conversation = 0;
  } else if (overhead > total) {
    const scale = total / overhead;
    const raw = [s * scale, t * scale, a * scale];
    const floored = raw.map((v) => Math.floor(v));
    const rem = total - (floored[0] + floored[1] + floored[2]);
    const order = [0, 1, 2].sort((i, j) => (raw[j] - floored[j]) - (raw[i] - floored[i]));
    for (let k = 0; k < rem; k++) floored[order[k]]++;
    [s, t, a] = floored;
    conversation = 0;
  } else {
    conversation = total - overhead;
  }

  return {
    system: s,
    tools: t,
    subagents: a,
    conversation,
    ...(Number.isInteger(toolCount) && toolCount >= 0 && { toolCount }),
    ...(Number.isInteger(subagentCount) && subagentCount > 0 && { subagentCount }),
    ...(Number.isInteger(messagesLength) && messagesLength >= 0 && { messagesLength }),
  };
}

/**
 * Enriches a `session.usage_info` payload with non-overlapping 4-way breakdown fields.
 * Preserves provider-reported `systemTokens` / `toolDefinitionsTokens` by carving out the
 * subagent prompt and `subagent_*` tool portions without double-counting.
 */
export function enrichUsageBreakdown(data, estimate) {
  if (!data || typeof data !== "object") return data;
  const currentTokens = Number.isFinite(data.currentTokens) && data.currentTokens >= 0 ? data.currentTokens : 0;
  const hasSystem = Number.isFinite(data.systemTokens) && data.systemTokens >= 0;
  const hasTools = Number.isFinite(data.toolDefinitionsTokens) && data.toolDefinitionsTokens >= 0;
  const hasSubagents = Number.isFinite(data.subagentDefinitionsTokens) && data.subagentDefinitionsTokens >= 0;

  let system;
  let tools;
  let subagents;
  let toolCount = Number.isInteger(data.toolCount) && data.toolCount >= 0 ? data.toolCount : estimate?.toolCount;
  let subagentCount = Number.isInteger(data.subagentCount) && data.subagentCount > 0 ? data.subagentCount : estimate?.subagentCount;
  const messagesLength = Number.isInteger(data.messagesLength) && data.messagesLength >= 0 ? data.messagesLength : estimate?.messagesLength;

  if (hasSubagents) {
    system = hasSystem ? data.systemTokens : estimate?.system ?? 0;
    tools = hasTools ? data.toolDefinitionsTokens : estimate?.tools ?? 0;
    subagents = data.subagentDefinitionsTokens;
  } else if (hasSystem || hasTools) {
    if (!estimate) return data;
    const rawSystem = hasSystem ? data.systemTokens : estimate.system ?? 0;
    const rawTools = hasTools ? data.toolDefinitionsTokens : estimate.tools ?? 0;
    const carvedPrompt = hasSystem ? Math.min(rawSystem, estimate.subagentPrompt ?? estimate.subagents ?? 0) : estimate.subagentPrompt ?? 0;
    const carvedTools = hasTools ? Math.min(rawTools, estimate.subagentTools ?? 0) : estimate.subagentTools ?? 0;
    system = hasSystem ? rawSystem - carvedPrompt : rawSystem;
    tools = hasTools ? rawTools - carvedTools : rawTools;
    subagents = carvedPrompt + carvedTools + (estimate.subagentCustom ?? 0);
  } else {
    if (!estimate) return data;
    system = estimate.system ?? 0;
    tools = estimate.tools ?? 0;
    subagents = estimate.subagents ?? 0;
  }

  const resolved = resolveContextBreakdown({ currentTokens, system, tools, subagents, toolCount, subagentCount, messagesLength });
  return {
    ...data,
    systemTokens: resolved.system,
    toolDefinitionsTokens: resolved.tools,
    subagentDefinitionsTokens: resolved.subagents,
    conversationTokens: resolved.conversation,
    ...(resolved.toolCount !== undefined && { toolCount: resolved.toolCount }),
    ...(resolved.subagentCount !== undefined && { subagentCount: resolved.subagentCount }),
    ...(resolved.messagesLength !== undefined && { messagesLength: resolved.messagesLength }),
  };
}
