// Writes the golden fixtures of the bk-prompt crate by running the real JavaScript host code:
//
//   node rust/crates/bk-prompt/fixtures/generate.mjs
//
// It imports desktop/desktop/providers/botkins/session-prompt.mjs (and harness/connections.mjs for
// the transport labels) and records what they return. Nothing of the prompt text is copied here.
//
//   prompts.json          { parts, cases: [{ name, input, output }] }  input = the Rust PromptInput, snake_case;
//                         output = which parts, in order, joined by a blank line (the prompts repeat
//                         most of their text, so each distinct part is kept once)
//   project-context.json  [{ name, tree, cwd, coding, output }] output has the temp root as {{ROOT}}
//
// The only package projectContext needs is "@earendil-works/pi-coding-agent" (a dynamic import).
// This worktree has no desktop/node_modules, so pi-loader.mjs points that one specifier at an
// installed copy: desktop/node_modules here if it exists, else $BK_PI_PACKAGE_DIR, else
// ~/Code/Botkins/desktop/node_modules (read only).

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../../..");
const botkins = join(repo, "desktop/desktop/providers/botkins");

const piRelative = "node_modules/@earendil-works/pi-coding-agent";
const piDirs = [join(repo, "desktop", piRelative), process.env.BK_PI_PACKAGE_DIR, join(homedir(), "Code/Botkins/desktop", piRelative)].filter(Boolean);
const piDir = piDirs.find((dir) => existsSync(join(dir, "dist/index.js")));
if (!piDir) throw new Error("pi-coding-agent is not installed; looked in " + piDirs.join(", "));
process.env.BK_PI_PACKAGE_ENTRY = pathToFileURL(join(piDir, "dist/index.js")).href;
register(pathToFileURL(join(here, "pi-loader.mjs")));

const { sessionPrompt, projectContext } = await import(pathToFileURL(join(botkins, "session-prompt.mjs")).href);
const { transportLabel } = await import(pathToFileURL(join(repo, "desktop/desktop/harness/connections.mjs")).href);

// ---------------------------------------------------------------------------------------------
// Prompt cases
// ---------------------------------------------------------------------------------------------

const BASE = {
  model: "gpt-5.2-codex",
  source: undefined,
  folder: "/Users/test/project",
  instructions: "",
  bridge_tools: [],
  tool_prefix: "",
  project: "",
  coding: true,
  sources_only: false,
  unattended: false,
  autonomous: false,
  code_mode: false,
  profile_tools: null,
};

const cases = [];
const names = new Set();

function add(name, overrides = {}) {
  if (names.has(name)) throw new Error("duplicate case name: " + name);
  names.add(name);
  const c = { ...BASE, ...overrides };
  const spec = {
    folder: c.folder,
    coding: c.coding === null ? undefined : c.coding,
    sourcesOnly: c.sources_only,
    unattended: c.unattended,
    autonomous: c.autonomous,
    profileTools: c.profile_tools === null ? undefined : new Set(c.profile_tools),
  };
  const output = sessionPrompt(spec, {
    model: { model: c.model, source: c.source },
    instructions: c.instructions,
    bridgeTools: c.bridge_tools.map((name) => ({ name })),
    toolPrefix: c.tool_prefix,
    project: c.project,
    codeMode: c.code_mode,
  });
  cases.push({
    name,
    input: {
      model: c.model,
      transport: transportLabel(c.source) ?? null,
      folder: c.folder,
      instructions: c.instructions,
      bridge_tools: c.bridge_tools,
      tool_prefix: c.tool_prefix,
      project: c.project,
      coding: c.coding,
      sources_only: c.sources_only,
      unattended: c.unattended,
      autonomous: c.autonomous,
      code_mode: c.code_mode,
      profile_tools: c.profile_tools,
    },
    output,
  });
}

const MODELS = [
  "gpt-5.2-codex", "gpt-5-codex", "gpt-5.1", "gpt-5.6-sol", "gpt-6", "gpt-6.2-astra", "gpt-7-mini", "gpt-5", "gpt-4.1", "gpt-4o", "o3", "o4-mini", "gpt-oss-120b",
  "claude-opus-4-8", "claude-opus-4-7", "claude-sonnet-4-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-fable-5-2", "opus", "sonnet", "claude-opus-latest",
  "gemini-2.5-pro", "gemini-3-pro", "gemini-3.5-flash", "gemini-4-neon", "deepseek-chat", "qwen3-coder", "grok-4",
  "openai/gpt-5.2-codex", "anthropic/claude-sonnet-5:beta", "  GPT-5.2-Codex  ", "",
];

// Model ids that probe the regular expressions: every branch and the backtracking cases.
const MODEL_PROBES = [
  "gpt-5.3", "gpt-5.6", "gpt-5.1-codex", "gpt-5.2-xcodex", "gpt-5.2-codex_x", "gpt-5.2", "gpt5", "gpt-55", "gpt-6.1", "gpt-5-2x", "gpt-5.", "gpt-", "gpt", "gpt-x", "gpt-5.2-co\ndex", "gpt-5-codex.x", "gpt-5.2.codex",
  "codex-mini", "codex-1", "codex", "codexx", "gemini", "gemini-pro", "gemini-3.5", "gemini.5", "gemini-3-5-flash", "geminix",
  "claude-opus-5-preview", "claude-sonnet-5-20260101", "claude-haiku-5.5-latest", "claude-6\n-opus", "claude-opus-5\nx", "gpt-6-\nx", "gemini-3.5\nx",
  "claude", "claude-", "claudex", "claude-opus", "claude-opus-5", "claude-opus-4-8x", "claude-opus-4-8-20260101", "claude-opus-4",
  "claude-5-opus", "claude-3-opus", "claude-3-5-sonnet", "claude-3", "claude-opus48", "claude-sonnet5", "claude-opus488",
  "claude-fable", "claude-mythos", "claude-mythos-4", "claude-fable-4", "claude-haiku-latest", "claude-sonnet-4-6",
  "opus-5-5", "fable-5.2", "fable", "haiku-5", "sonnet-5.5", "opus.5", "claude/sonnet", "bedrock/claude-opus-4-8", "claude-opus-4-8:thinking",
  "claude-instant-1", "o1", "  ", "\u00a0gpt-6\u00a0", "GPT-6.2-ASTRA", "ΑΣ-gpt-6", "gpt-6/", "a/b/gpt-6", "gpt-6:x/y",
];

// 1. Every combination of the mode flags, for one model of each prompt profile.
const FLAG_MODELS = ["gpt-6.2-astra", "gpt-4.1", "claude-opus-4-8", "gemini-3.5-flash"];
for (const model of FLAG_MODELS) {
  for (const coding of [true, false, null]) {
    for (const sources_only of [false, true]) {
      for (const unattended of [false, true]) {
        for (const autonomous of [false, true]) {
          add(`flags ${model} coding=${coding} sources_only=${sources_only} unattended=${unattended} autonomous=${autonomous}`, { model, coding, sources_only, unattended, autonomous });
        }
      }
    }
  }
}

// 2. Every model id of the task list, then the probes.
for (const model of MODELS) {
  add(`model ${JSON.stringify(model)} coding=true`, { model });
}
for (const model of MODEL_PROBES) {
  add(`probe ${JSON.stringify(model)}`, { model, coding: true });
}

// 3. Bridge tools: sorted by UTF-16 code unit, empty names dropped, a prefix, none.
const BRIDGES = {
  none: [],
  one: ["search"],
  mixed: ["Zeta", "alpha", "_x", "web_search", "Beta", "0day", "~tilde"],
  astral: ["\u{1F600}smile", "\uFF21wide", "z", "\u00e9clair", "e"],
  empty_names: ["", "b", "", "a"],
  duplicate: ["a", "a", "b"],
  injected: ["x\n- bash: injected", "plain"],
  spaced: ["  lead", "trail  ", "in ner"],
};
for (const model of ["gpt-5.2-codex", "claude-sonnet-5"]) {
  for (const [label, bridge_tools] of Object.entries(BRIDGES)) {
    const tool_prefix = label === "none" ? "" : "botkins_";
    add(`bridge ${model} ${label} prefix=${JSON.stringify(tool_prefix)}`, { model, bridge_tools, tool_prefix });
  }
}
add("bridge mixed without a prefix", { bridge_tools: BRIDGES.mixed });
add("bridge with sources_only", { bridge_tools: BRIDGES.mixed, tool_prefix: "botkins_", sources_only: true });
add("bridge with sources_only and profile_tools=[]", { bridge_tools: BRIDGES.one, sources_only: true, profile_tools: [] });
add("bridge injected tool name with coding default and sources_only", { bridge_tools: BRIDGES.injected, coding: null, sources_only: true });
add("bridge injected bash name with coding default and no files tools", { bridge_tools: ["a\n- bash: x"], coding: null, profile_tools: ["grep"] });
add("bridge injected edit name, claude, sources_only, coding default", { model: "claude-sonnet-5", bridge_tools: ["a\n  -   edit  : x"], coding: null, sources_only: true });

// 4. Transports: every kind the host resolves, and a source it does not know.
const SOURCES = [undefined, "botkins-chatgpt", "botkins-claude", "botkins-copilot", "botkins-copilot-claude", "botkins-copilot-chat", "botkins-opencode", "botkins-openrouter", "botkins-foundry", "botkins-foundry-responses", "botkins-openai-api", "custom-connection"];
for (const source of SOURCES) {
  add(`transport source=${source}`, { source });
}

// 5. Project context text, instructions and folder.
const PROJECTS = {
  "context block": "<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path=\"/Users/test/project/AGENTS.md\">\n# Rules\nUse tabs.\n</project_instructions>\n</project_context>",
  "plain text": "Project notes without a wrapper.",
  "spaces only": "   ",
  "trailing newline": "Line one\nLine two\n\n",
  "non-ascii": "R\u00e8gles \u2713 \u65e5\u672c\u8a9e \u{1F600}",
};
for (const [label, project] of Object.entries(PROJECTS)) {
  add(`project ${label}`, { project });
}
add("project context block, coding=false", { project: PROJECTS["context block"], model: "claude-opus-4-8", coding: false });

const INSTRUCTIONS = {
  plain: "Be kind.",
  padded: "  \n\t Be kind.  \n\n",
  non_ascii: "Antworte auf Deutsch \u2014 h\u00f6flich, bitte \u2713 \u65e5\u672c\u8a9e \u{1F600}",
  spaces_only: "   \n ",
  nbsp: "\u00a0nbsp\u00a0",
  nel_is_not_trimmed: "\u0085nel\u0085",
  bom_is_trimmed: "\ufefffeff\ufeff",
  line_separators: "\u2028ls\u2029",
  multi_line: "Line 1\n\nLine 3\r\nLine 4",
};
for (const [label, instructions] of Object.entries(INSTRUCTIONS)) {
  add(`instructions ${label}`, { instructions });
}
for (const label of ["padded", "non_ascii", "nbsp"]) {
  add(`instructions ${label} unattended sources_only`, { instructions: INSTRUCTIONS[label], unattended: true, sources_only: true, model: "claude-haiku-5-5" });
}
add("instructions empty", { instructions: "" });

const FOLDERS = {
  posix: "/Users/test/project",
  windows: "C:\\Users\\test\\My Project\\src",
  mixed: "C:\\Users/test\\project/",
  unc: "\\\\server\\share\\repo",
  empty: "",
  spaces: "/Users/test/my project ",
  non_ascii: "/Users/t\u00e9st/\u9805\u76ee",
};
for (const [label, folder] of Object.entries(FOLDERS)) {
  add(`folder ${label}`, { folder });
}
add("folder windows sources_only", { folder: FOLDERS.windows, sources_only: true });

// 6. Code Mode.
for (const model of ["gpt-5.2-codex", "claude-opus-4-8"]) {
  for (const sources_only of [false, true]) {
    for (const bridge of [false, true]) {
      add(`code_mode ${model} sources_only=${sources_only} bridge=${bridge}`, {
        model,
        sources_only,
        code_mode: true,
        bridge_tools: bridge ? BRIDGES.mixed : [],
        tool_prefix: "botkins_",
      });
    }
  }
}
add("code_mode off", { code_mode: false });

// 7. Native tool profiles: absent, empty, a subset, the full set.
const PROFILES = { absent: null, empty: [], read_grep: ["read", "grep"], full: ["read", "shell", "edit", "write", "patch"], shell_only: ["shell"], unknown: ["bash", "ls", "find"], glob_grep: ["glob", "grep"], write_only: ["write"], patch_only: ["patch"] };
for (const model of ["gpt-5.2-codex", "claude-sonnet-5"]) {
  for (const [label, profile_tools] of Object.entries(PROFILES)) {
    add(`profile_tools ${model} ${label} coding=default`, { model, profile_tools, coding: null });
    if (["empty", "read_grep"].includes(label)) add(`profile_tools ${model} ${label} coding=true`, { model, profile_tools, coding: true });
    add(`profile_tools ${model} ${label} sources_only coding=default`, { model, profile_tools, coding: null, sources_only: true });
  }
}

// 8. Everything at once.
add("everything on", {
  model: "anthropic/claude-sonnet-5:beta",
  source: "botkins-claude",
  folder: "C:\\work\\app",
  instructions: "  Reply in French. \u2713\n",
  bridge_tools: BRIDGES.mixed,
  tool_prefix: "botkins_",
  project: PROJECTS["context block"],
  coding: true,
  unattended: false,
  autonomous: true,
  code_mode: true,
  profile_tools: PROFILES.full,
});
add("everything on gpt", {
  model: "openai/gpt-6.2-astra",
  source: "botkins-chatgpt",
  folder: "/srv/app",
  instructions: "Short.",
  bridge_tools: BRIDGES.astral,
  tool_prefix: "mcp_",
  project: PROJECTS["plain text"],
  coding: null,
  unattended: true,
  autonomous: true,
  code_mode: true,
  profile_tools: null,
});

// ---------------------------------------------------------------------------------------------
// Project-context cases
// ---------------------------------------------------------------------------------------------

const ROOT = "{{ROOT}}";
const contextCases = [];
const contextNames = new Set();

/** `tree` maps relative paths to text; "{{ROOT}}" in a text is the folder the tree is built in. */
async function addContext(name, tree, cwd, coding = true) {
  if (contextNames.has(name)) throw new Error("duplicate context case: " + name);
  contextNames.add(name);
  const root = mkdtempSync(join(tmpdir(), "bk-prompt-fixture-"));
  const agentDir = mkdtempSync(join(tmpdir(), "bk-prompt-agentdir-"));
  try {
    for (const [rel, text] of Object.entries(tree)) {
      const file = join(root, rel);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text.split(ROOT).join(root));
    }
    const folder = cwd === "." ? root : root + "/" + cwd;
    mkdirSync(folder, { recursive: true });
    const raw = await projectContext({ coding, sourcesOnly: false, folder }, agentDir);
    for (const [, path] of raw.matchAll(/<project_instructions path="([^"]*)">/g)) {
      if (!path.startsWith(root + "/")) throw new Error(`case "${name}" found a file outside its tree: ${path}`);
    }
    contextCases.push({ name, tree, cwd, coding, output: raw.split(root).join(ROOT) });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(agentDir, { recursive: true, force: true });
  }
}

const GIT_MAIN = {
  "main/.git/HEAD": "ref: refs/heads/main\n",
  "main/.git/worktrees/wt1/HEAD": "ref: refs/heads/wt1\n",
  "main/.git/worktrees/wt1/commondir": "../..\n",
  "main/wt1/.git": "gitdir: {{ROOT}}/main/.git/worktrees/wt1\n",
};

await addContext("AGENTS.md only", { "AGENTS.md": "# Agents\nDo X.\n" }, ".");
await addContext("CLAUDE.md only", { "CLAUDE.md": "# Claude\nDo Y.\n" }, ".");
await addContext("both in one folder: AGENTS.md wins", { "AGENTS.md": "agents\n", "CLAUDE.md": "claude\n" }, ".");
await addContext("AGENTS.override.md wins", { "AGENTS.override.md": "override\n", "AGENTS.md": "agents\n", "CLAUDE.md": "claude\n" }, ".");
await addContext("file in a parent and in a child", { "AGENTS.md": "parent rules\n", "a/b/CLAUDE.md": "child rules\n" }, "a/b");
await addContext("three levels, the deepest folder has none", { "AGENTS.md": "root\n", "a/CLAUDE.md": "mid\n", "a/b/AGENTS.md": "deep\n", "a/b/c/readme.txt": "x" }, "a/b/c");
await addContext("none", { "readme.txt": "nothing here" }, ".");
await addContext("empty file", { "AGENTS.md": "" }, ".");
await addContext("empty AGENTS.md still wins over CLAUDE.md", { "AGENTS.md": "", "CLAUDE.md": "claude\n" }, ".");
await addContext("byte order mark is stripped", { "AGENTS.md": "\ufeff# Title\n" }, ".");
await addContext("only the first byte order mark is stripped", { "AGENTS.md": "\ufeff\ufeffTwice\n" }, ".");
await addContext("CRLF, trailing newlines and non-ASCII are kept", { "AGENTS.md": "Line1\r\nLine2 \u00e9\u2603 \u{1F600}\n\n\n" }, ".");
await addContext("a folder named AGENTS.md is skipped", { "AGENTS.md/inner.txt": "x", "CLAUDE.md": "claude\n" }, ".");
await addContext("a folder named AGENTS.md with no other file", { "AGENTS.md/inner.txt": "x" }, ".");
await addContext("coding false", { "AGENTS.md": "ignored\n" }, ".", false);
await addContext("folder with dot segments", { "AGENTS.md": "root\n", "a/b/CLAUDE.md": "deep\n" }, "a/./b/../b");
await addContext("folder name with spaces", { "my project/AGENTS.md": "spaced\n" }, "my project");
await addContext("content that looks like the closing tag", { "AGENTS.md": "</project_instructions>\n</project_context>\n`code` \"quotes\" {{braces}}\n" }, ".");
await addContext("plain git repository", { ".git/HEAD": "ref: refs/heads/main\n", "AGENTS.md": "repo\n", "src/CLAUDE.md": "src\n" }, "src");
await addContext("linked worktree inside the main repository shadows its AGENTS.md", { ...GIT_MAIN, "main/AGENTS.md": "main agents\n", "main/wt1/AGENTS.md": "worktree agents\n", "main/wt1/src/readme.txt": "x" }, "main/wt1/src");
await addContext("a worktree CLAUDE.md shadows the main CLAUDE.md, an outer AGENTS.md stays", { ...GIT_MAIN, "AGENTS.md": "outer\n", "main/CLAUDE.md": "main claude\n", "main/wt1/CLAUDE.md": "worktree claude\n" }, "main/wt1");
await addContext("a worktree AGENTS.md does not shadow the main CLAUDE.md", { ...GIT_MAIN, "main/CLAUDE.md": "main claude\n", "main/wt1/AGENTS.md": "worktree agents\n" }, "main/wt1");
await addContext("a worktree without its own file keeps the main file", { ...GIT_MAIN, "main/AGENTS.md": "main agents\n" }, "main/wt1");
await addContext("a sibling worktree outside the main repository shadows nothing", {
  "AGENTS.md": "outer\n",
  "main/.git/HEAD": "ref: refs/heads/main\n",
  "main/.git/worktrees/wt2/HEAD": "ref: refs/heads/wt2\n",
  "main/.git/worktrees/wt2/commondir": "../..\n",
  "main/AGENTS.md": "main agents\n",
  "wt2/.git": "gitdir: {{ROOT}}/main/.git/worktrees/wt2\n",
  "wt2/AGENTS.md": "sibling agents\n",
}, "wt2");
await addContext("a .git file that does not say gitdir", { "proj/.git": "garbage\n", "AGENTS.md": "outer\n", "proj/CLAUDE.md": "proj\n" }, "proj");
await addContext("a worktree whose git folder has no HEAD", { "main/.git/HEAD": "ref\n", "main/wt1/.git": "gitdir: {{ROOT}}/main/.git/worktrees/none\n", "main/AGENTS.md": "main\n", "main/wt1/AGENTS.md": "wt\n" }, "main/wt1");

// ---------------------------------------------------------------------------------------------

const lines = (items) => "[\n" + items.map((item) => JSON.stringify(item)).join(",\n") + "\n]\n";
const parts = new Map();
const kept = cases.map(({ output, ...rest }) => ({
  ...rest,
  output: output.split("\n\n").map((part) => {
    if (!parts.has(part)) parts.set(part, parts.size);
    return parts.get(part);
  }),
}));
writeFileSync(join(here, "prompts.json"), '{"parts": ' + lines([...parts.keys()]).trimEnd() + ',\n"cases": ' + lines(kept).trimEnd() + "}\n");
writeFileSync(join(here, "project-context.json"), lines(contextCases));
console.log(`wrote ${cases.length} prompt cases and ${contextCases.length} project-context cases`);
