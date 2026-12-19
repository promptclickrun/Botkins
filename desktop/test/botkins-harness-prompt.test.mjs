import test from "node:test";
import assert from "node:assert/strict";
import {
  botkinsHarnessPrompt,
  HARNESS_IDENTITY,
  isGpt5PromptProfile,
  resolvePromptProfile,
} from "../desktop/providers/botkins/prompt.mjs";
import { botkinsPrompt } from "../desktop/providers/pi/extension-shared.mjs";
import { sessionPrompt } from "../desktop/providers/botkins/session-prompt.mjs";
import prompt from "../desktop/providers/botkins/capabilities/prompt.capability.mjs";

// Pi's own prompt, cut short: preamble, then each section in its tag.
const PI = [
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
  "<tools>\n- read: Read file contents\n- bash: Execute bash commands (ls, grep, find, etc.)\n</tools>",
  "<rules>\n- Use read to examine files instead of cat or sed.\n- You can inspect PI_* environment variables for current model and session details.\n- Be concise in your responses\n</rules>",
  "<docs>\nPi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):\n- Main documentation: /pi/README.md\n</docs>",
  "<project_context>\nProject rules here.\n</project_context>",
  "<cwd>\n/work\n</cwd>",
].join("\n\n");

const SECTIONS = {
  tools: "<tools>\n- read: Read file contents\n</tools>",
  rules: "<rules>\n- Use read to examine files instead of cat or sed.\n- Be concise in your responses\n</rules>",
  project: "<project_context>\nProject rules here.\n</project_context>",
  cwd: "<cwd>\n/work\n</cwd>",
};

test("Botkins harness prompt uses Botkins identity, coding rules, and persistence tail", () => {
  const out = botkinsHarnessPrompt(SECTIONS, "You are Testy.", { model: { model: "claude-sonnet-4.5" } });
  assert.ok(out.startsWith(HARNESS_IDENTITY));
  assert.doesNotMatch(out, /inside pi\b/i);
  assert.doesNotMatch(out, /\bpi sdk\b/i);
  assert.doesNotMatch(out, /\bGitHub Copilot\b/i);
  assert.doesNotMatch(out, /PI_\*/);
  assert.doesNotMatch(out, /<docs>|Pi documentation/);

  assert.doesNotMatch(out, /Prioritize brevity/);
  assert.match(out, /\*\*USE PARALLEL TOOL CALLING\*\*/);
  assert.match(out, /<rules_for_code_changes>/);
  assert.match(out, /<linting_building_testing>/);
  assert.match(out, /<prohibited_actions>/);
  assert.match(out, /<exploration_and_reading_files>/);
  assert.match(out, /<autonomy_and_persistence>/);
  assert.match(out, /<task_completion>/);
  assert.match(out, /If an initial approach fails, try alternative tools or methods before concluding the task is impossible/);
  assert.match(out, /^Model: claude-sonnet-4\.5\.$/m);
  assert.doesNotMatch(out, /Transport:/, "the model name alone does not identify a transport");

  // Preserves Botkins' dynamic blocks and places bot instructions before closing task_completion block
  assert.match(out, /<tools>\n- read: Read file contents/);
  assert.match(out, /<rules>\n- Use read to examine files instead of cat or sed\.\n- Be concise in your responses\n<\/rules>/);
  assert.ok(out.includes("<project_context>\nProject rules here.\n</project_context>"));
  assert.ok(out.includes("<cwd>\n/work\n</cwd>"));
  assert.ok(out.includes("You are Testy."));
  assert.ok(out.indexOf("You are Testy.") < out.indexOf("<task_completion>"));

  for (const sdk of ["A custom prompt.", PI + "\n\n<addendum>FOREIGN</addendum>"]) {
    const built = botkinsHarnessPrompt(sdk, "Extra.");
    assert.ok(built.includes(HARNESS_IDENTITY));
    assert.match(built, /Extra\./);
    assert.doesNotMatch(built, /A custom prompt|FOREIGN|PI_\*|Project rules here/);
  }
});

test("both engines keep chat presentation separate from project edits and respect explicit output formats", () => {
  const instructions = "Reply with a nested list of at least 125 words. Preserve Zoë and 東京.";
  for (const legacy of [false, true]) {
    for (const model of ["gpt-6.3-astra", "claude-opus-5-5", "gemini-4-neon", "custom-deployment"]) {
      for (const coding of [false, true]) {
        const out = sessionPrompt({ model: { model }, coding }, { legacy, instructions });
        const tone = out.slice(out.indexOf("# Tone and style"), out.indexOf("<tools>"));
        assert.match(tone, /chat prose/i);
        assert.match(tone, /requested (?:output )?format/);
        assert.ok(out.includes(instructions));
        assert.doesNotMatch(out, /100 words or less|never nest lists|Default to ASCII/);
        assert.equal(out.includes("<linting_building_testing>"), coding);
      }
    }
  }
});

test("both engines distinguish a confirmed wake from an untracked background job", () => {
  for (const legacy of [false, true]) {
    for (const model of ["gpt-6", "claude-opus-5-5", "gemini-4-neon", "custom-deployment"]) {
      const prompt = sessionPrompt({ model: { model }, coding: true }, { legacy });
      assert.doesNotMatch(prompt, /take as many turns as needed|default subagents to waiting/i);
      assert.doesNotMatch(prompt, /independent work, then end the turn/i);
      assert.match(prompt, /confirmed.*wake/i);
      assert.match(prompt, /inline/i);
      assert.match(prompt, /do not poll/i);
    }
  }
});

test("unattended mode tells the model there is no user, forbids stopping to ask, and omits interactive progress updates", () => {
  const out = botkinsHarnessPrompt(SECTIONS, "You are Testy.", {
    model: { model: "claude-opus-5.5" },
    unattended: true,
    coding: true,
  });
  assert.match(out, /unattended mode\. Nobody is watching this run/);
  assert.match(out, /Do not stop to ask questions or request confirmation/);
  assert.doesNotMatch(out, /before asking for clarification/);
  assert.doesNotMatch(out, /<user_progress_updates>/);
  assert.match(out, /Do not stop to ask clarifying questions or request confirmation/);
});

test("GPT family classification covers GPT-5 codex / 5.3+ / 5.6+ / 6 / 6.1 / 6.2 / future majors and leaves legacy GPT default", () => {
  // Legacy GPT & o-series use the default profile.
  for (const id of ["gpt-4.1", "gpt-4o", "gpt-5", "gpt-5-mini", "gpt-5.1", "gpt-5.2", "o3", "o4-mini"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "default", `${id} should use default`);
    assert.equal(p.gptProse, false, `${id} should not use gptProse`);
  }

  // GPT-5 codex & 5.3-5.5 -> gpt-modern prose without subagent_usage / simplicity
  for (const id of ["gpt-5-codex", "gpt-5.1-codex", "openai/gpt-5.2-codex", "gpt-5.3-codex", "gpt-5.4", "gpt-5.5", "codex-mini"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "gpt-modern", `${id} should use gpt-modern`);
    assert.equal(p.gptProse, true);
    assert.equal(p.gptSubagentDiscipline, false);
    assert.equal(p.gptSimplicity, false);
    assert.equal(isGpt5PromptProfile(id), true);
  }

  // GPT-5.6+ -> adds subagent_usage
  for (const id of ["gpt-5.6-sol", "gpt-5.6-luna", "chatgpt/gpt-5.6-terra", "gpt-5.7-nova"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "gpt-modern", `${id} should use gpt-modern`);
    assert.equal(p.gptSubagentDiscipline, true, `${id} should enable subagent_usage`);
    assert.equal(p.gptSimplicity, false);
  }

  // GPT-6, 6.1, 6.2, and future majors -> adds simplicity bullet + subagent_usage
  for (const id of ["gpt-6", "gpt-6-astra", "gpt-6-sol", "gpt-6.1", "gpt-6.1-terra", "gpt-6.2-astra", "openai/gpt-6.3-orion", "gpt-7", "gpt-7.1-zenith"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "gpt-modern", `${id} should use gpt-modern`);
    assert.equal(p.gptProse, true);
    assert.equal(p.gptSubagentDiscipline, true);
    assert.equal(p.gptSimplicity, true, `${id} should enable simplicity rule`);
  }

  const g6 = botkinsHarnessPrompt(SECTIONS, "You are Testy.", { model: { model: "gpt-6.2-astra" }, coding: true });
  assert.match(g6, /Lead with the outcome\/main result/);
  assert.match(g6, /<editing_constraints>/);
  assert.match(g6, /Surface errors explicitly/);
  assert.match(g6, /Prefer the simplest implementation that fully satisfies the request/);
  assert.match(g6, /<subagent_usage>/);
});

test("Claude family classification covers Opus 4.8+, Opus/Sonnet/Haiku/Fable/Mythos 5+, and future Claude tiers", () => {
  // Older Claude (<= 4.7) has no tight brevity or progress block.
  for (const id of ["claude-sonnet-4.5", "claude-opus-4.6", "claude-opus-4.7", "claude-3-7-sonnet", "claude-haiku-4-5"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "claude", `${id} should be claude`);
    assert.equal(p.tightBrevity, false);
    assert.equal(p.progressStyle, "none");
  }

  // Modern Claude (Opus 4.8+, any 5+ tier including Fable, Mythos, future tiers, hyphen or dot versions)
  for (const id of [
    "claude-opus-4.8",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-opus-5.5",
    "anthropic/claude-opus-5-5",
    "claude-sonnet-5",
    "claude-sonnet-5.5",
    "claude-haiku-5.5",
    "claude-fable-5",
    "claude-fable-5.2",
    "claude-fable-5-2",
    "claude-mythos-5.1",
    "claude-nova-6.0",
    "fable",
    "mythos",
  ]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "claude-modern", `${id} should be claude-modern`);
    assert.equal(p.tightBrevity, true);
    assert.equal(p.progressStyle, "claude");
  }

  const c55 = botkinsHarnessPrompt(SECTIONS, "You are Testy.", { model: { model: "claude-fable-5.2" }, coding: true });
  assert.match(c55, /Prioritize brevity\. Default to the shortest possible response/);
  assert.match(c55, /<user_progress_updates>/);
  assert.match(c55, /Skip narration of routine, same-phase follow-through/);
  assert.doesNotMatch(c55, /<reduce_aggressive_code_changes>/);
});

test("Gemini family classification covers Argon, Neon, Carbon, 3.5+, and future Gemini generations", () => {
  // Older Gemini (< 3.5) -> gemini without aggressive-edit guard
  for (const id of ["gemini-2.5-pro", "gemini-3-pro-preview", "gemini-3.1-pro"]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "gemini", `${id} should be gemini`);
    assert.equal(p.reduceAggressiveEdits, false);
    assert.equal(p.progressStyle, "none");
  }

  // Gemini 3.5+, Gemini 4 (Argon, Neon, Carbon, etc.), Gemini 5+, or unversioned codename
  for (const id of [
    "gemini-3.5-flash",
    "gemini-3.8-flash",
    "gemini-4-argon",
    "gemini-4-neon",
    "gemini-4-carbon",
    "google/gemini-4.1-xenon",
    "gemini-5-pro",
    "gemini-neon",
  ]) {
    const p = resolvePromptProfile(id);
    assert.equal(p.family, "gemini", `${id} should be gemini`);
    assert.equal(p.reduceAggressiveEdits, true, `${id} should enable reduceAggressiveEdits`);
    assert.equal(p.progressStyle, "gemini", `${id} should enable gemini progress updates`);
  }

  const gem = botkinsHarnessPrompt(SECTIONS, "You are Testy.", { model: { model: "gemini-4-neon" }, coding: true });
  assert.match(gem, /<reduce_aggressive_code_changes>/);
  assert.match(gem, /Prefer explanations over code changes/);
  assert.match(gem, /natural breaks/);
  assert.doesNotMatch(gem, /\d+ tool calls in a row/);
});

test("sourcesOnly / non-coding sessions omit coding-only rules while keeping tone, safety, and persistence", () => {
  const out = botkinsHarnessPrompt(SECTIONS, "You are Testy.", {
    model: { model: "gemini-4-carbon" },
    sourcesOnly: true,
    coding: false,
    unattended: true,
  });
  assert.doesNotMatch(out, /<rules_for_code_changes>/);
  assert.doesNotMatch(out, /<linting_building_testing>/);
  assert.doesNotMatch(out, /<destructive_actions>/);
  assert.doesNotMatch(out, /<reduce_aggressive_code_changes>/);
  assert.match(out, /unattended mode\. Nobody is watching this run/);
  assert.match(out, /<task_completion>/);
});

test("standalone Pi drops its own self-description and rules", () => {
  const out = botkinsPrompt(PI, "You are Testy.");
  assert.doesNotMatch(out, /running inside pi|PI_\* environment variables/);
  assert.match(out, /You are Testy\./);
});

test("the prompt capability passes session model, coding, sourcesOnly, and unattended options", async () => {
  const handlers = {};
  const session = {
    instructions: "You are Testy.",
    model: { model: "gpt-6.1-sol" },
    spec: { coding: true, sourcesOnly: false, unattended: true },
  };
  prompt.extension({ on: (name, handler) => (handlers[name] = handler) }, { session });
  const { systemPrompt } = await handlers.before_agent_start({ systemPrompt: PI });
  assert.match(systemPrompt, /You are Testy/);
  assert.doesNotMatch(systemPrompt, /inside pi|Project rules here/);
  const user = { role: "user", content: "user text" };
  for (const payload of [
    { messages: [{ role: "system", content: "FOREIGN" }, user] },
    { system: "FOREIGN", messages: [user, { role: "system", content: "FOREIGN" }] },
    { instructions: "FOREIGN", input: [user, { role: "developer", content: "FOREIGN" }] },
  ]) {
    const body = await handlers.before_provider_request({ payload });
    assert.doesNotMatch(JSON.stringify(body), /FOREIGN/);
    assert.equal(body.instructions ?? body.system ?? body.messages[0].content, systemPrompt);
    assert.deepEqual((body.input ?? body.messages).at(-1), user);
  }
  assert.match(systemPrompt, /unattended mode/);
  assert.match(systemPrompt, /Prefer the simplest implementation/);
});

test("approve-all (autonomous) works as if the user is away, without unattended framing", () => {
  const out = botkinsHarnessPrompt(SECTIONS, "You are Testy.", { model: { model: "claude-opus-5.5" }, autonomous: true, coding: true });
  assert.match(out, /may not be at the computer/);
  assert.doesNotMatch(out, /unattended mode/);
  assert.doesNotMatch(out, /before asking for clarification/);
  assert.match(out, /without waiting for user input/);
  assert.match(out, /unless your instructions name that situation/);
  // Progress updates still show for a person who may glance at the chat.
  assert.match(out, /<user_progress_updates>/);
  // Unattended wins when both are set.
  const both = botkinsHarnessPrompt(SECTIONS, "", { model: { model: "claude-opus-5.5" }, autonomous: true, unattended: true });
  assert.match(both, /unattended mode/);
  assert.doesNotMatch(both, /may not be at the computer/);
  // Only interactive sessions ask for clarification after checking the evidence.
  const ask = botkinsHarnessPrompt(SECTIONS, "", { model: { model: "claude-opus-5.5" } });
  assert.match(ask, /evidence before asking for clarification/);
  assert.match(sessionPrompt({ autonomous: true }, { legacy: true }), /may not be at the computer/);
});

test("default-profile models (DeepSeek, Kimi, Qwen, unknown) get the tight brevity line", () => {
  for (const id of ["deepseek-v4", "kimi-k3", "qwen3-coder", "gpt-4.1", "some-new-model"]) {
    const out = botkinsHarnessPrompt(SECTIONS, "", { model: { model: id } });
    assert.match(out, /Prioritize brevity\. Default to the shortest possible response/, id);
  }
});
