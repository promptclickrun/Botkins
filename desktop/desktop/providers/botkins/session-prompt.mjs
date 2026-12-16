import { botkinsHarnessPrompt } from "./prompt.mjs";
import { SHELL_GUIDELINES, SHELL_SNIPPET } from "./shell.mjs";

/**
 * The engine's file and shell tools, as the model sees them in the prompt. The rules are the
 * Botkins legacy harness's (Pi's own tool guidelines and Botkins' shell rules), with the engine's tool
 * names: shell for bash, glob for find. Only the tool names differ between the two engines.
 */
const FILE_TOOLS = [
  ["read", "Read file contents", ["Use read to examine files instead of cat or sed."]],
  ["shell", SHELL_SNIPPET, SHELL_GUIDELINES.map((rule) => rule.replaceAll("bash", "shell").replace("grep, find and ls", "grep and glob"))],
  ["edit", "Make precise file edits with exact text replacement, including multiple disjoint edits in one call", ["Use edit for targeted changes. Batch changes to one file in a single call.", "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions."]],
  ["write", "Create or overwrite files", ["Use write only for new files or complete rewrites."]],
  ["grep", "Search file contents for patterns (respects .gitignore)", []],
  ["glob", "Find files by glob pattern (respects .gitignore)", []],
];

// Botkins legacy uses Pi's tool names with the same Botkins rules.
const LEGACY_FILE_TOOLS = FILE_TOOLS.flatMap((tool) => {
  if (tool[0] === "shell") return [["bash", SHELL_SNIPPET, SHELL_GUIDELINES]];
  if (tool[0] === "glob") return [["find", "Find files by glob pattern", []], ["ls", "List directory contents", []]];
  return [tool];
});

/**
 * GPT models get the engine's `patch` tool in place of `edit` and `write` (v2.3.2: a model id with
 * "gpt-" that isn't gpt-4 or an open-weight "oss" model), so their prompt names `patch`.
 */
const PATCH_TOOL = ["patch", "Edit, create or delete files with one patch in the engine's patch format", ["Use patch for edits, new files and deletions of small text files. Batch related text changes in one patch. Never patch archives, binaries or files over 2 MiB, even to delete them. For authorized cleanup use a targeted filesystem operation without reading the file."]];

export function usesPatch(modelId) {
  const id = String(modelId ?? "").toLowerCase();
  return id.includes("gpt-") && !id.includes("oss") && !id.includes("gpt-4");
}

/** The engine's file and shell tools this model gets. */
export function fileTools(modelId) {
  if (!usesPatch(modelId)) return FILE_TOOLS;
  return FILE_TOOLS.flatMap((tool) => (tool[0] === "edit" ? [PATCH_TOOL] : tool[0] === "write" ? [] : [tool]));
}

function toolsBlock(files, bridgeTools, prefix, tools = FILE_TOOLS) {
  const lines = files ? tools.map(([name, summary]) => "- " + name + ": " + summary) : [];
  // The provider already sends the full descriptions with the schemas. Keep a
  // compact name index in the prompt, stable across changes in discovery order.
  const names = Array.from(bridgeTools ?? [], tool => tool?.name).filter(Boolean).sort();
  if (names.length) lines.push("Available tools: " + names.map(name => prefix + name).join(", "));
  return "<tools>\n" + (lines.length ? lines.join("\n") : "(none)") + "\n\nAdditional tools may be available.\n</tools>";
}

/** Tool guidelines in inventory order, followed by the two shared closing rules. */
function rulesBlock(files, tools = FILE_TOOLS) {
  const rules = [...new Set([...(files ? tools.flatMap(([, , guidelines]) => guidelines) : []), "Be concise in your responses", "Show file paths clearly when working with files"])];
  return "<rules>\n" + rules.map((rule) => "- " + rule).join("\n") + "\n</rules>";
}

/**
 * The project's own guidance (AGENTS.md or CLAUDE.md in the folder and its parents), found the
 * way the Botkins legacy harness finds it (Pi's loadProjectContextFiles) and shown the same way. Only a
 * coding session has it, as on Botkins legacy. `agentDir` is an empty folder: no global file.
 */
export async function projectContext(spec, agentDir) {
  if (!spec.coding || spec.sourcesOnly || !spec.folder) return "";
  const { loadProjectContextFiles } = await import("@earendil-works/pi-coding-agent");
  const files = loadProjectContextFiles({ cwd: spec.folder, agentDir });
  if (!files.length) return "";
  return "<project_context>\nProject-specific instructions and guidelines:\n\n" + files.map(({ path, content }) => '<project_instructions path="' + path + '">\n' + content + "\n</project_instructions>").join("\n\n") + "\n</project_context>";
}

/** Both engines build the prompt from Botkins' tool inventory and the person's project files. */
export function sessionPrompt(spec, { model = spec.model, instructions, bridgeTools = [], toolPrefix = "", project = "", legacy = false, codeMode = false }) {
  const files = !spec.sourcesOnly;
  const available = legacy ? LEGACY_FILE_TOOLS : fileTools(model?.model);
  const tools = spec.profileTools ? available.filter(([name]) => spec.profileTools.has(name)) : available;
  return botkinsHarnessPrompt({
    tools: toolsBlock(files, bridgeTools, toolPrefix, tools),
    rules: rulesBlock(files, tools) + (codeMode ? "\n\nCode Mode is available. Use `execute` to combine Botkins lookups, filter large results locally and return only what you need. Use search() inside the program for exact paths. Call file and shell tools directly." : ""),
    project,
    cwd: "<cwd>\n" + String(spec.folder ?? "").replace(/\\/g, "/") + "\n</cwd>",
  }, instructions, {
    model,
    // Supplied by the executing session, never the saved preference (packages can force a fallback).
    legacy,
    coding: spec.coding,
    sourcesOnly: spec.sourcesOnly,
    unattended: Boolean(spec.unattended),
    autonomous: Boolean(spec.autonomous),
  });
}
