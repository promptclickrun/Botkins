import test from "node:test";
import assert from "node:assert/strict";
import { botkinsHarnessPrompt, HARNESS_IDENTITY, isGpt5PromptProfile } from "../desktop/providers/botkins/prompt.mjs";
import { botkinsPrompt } from "../desktop/providers/pi/extension-shared.mjs";
import prompt, { promptOptionsFor } from "../desktop/providers/botkins/capabilities/prompt.capability.mjs";

// Pi's own prompt, cut short: preamble, then each section in its tag.
const PI = [
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
  "<tools>\n- read: Read file contents\n- bash: Execute bash commands (ls, grep, find, etc.)\n</tools>",
  "<rules>\n- Use read to examine files instead of cat or sed.\n- You can inspect PI_* environment variables for current model and session details.\n- Be concise in your responses\n</rules>",
  "<docs>\nPi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):\n- Main documentation: /pi/README.md\n</docs>",
  "<project_context>\nProject rules here.\n</project_context>",
  "<cwd>\n/work\n</cwd>",
].join("\n\n");

test("Botkins harness prompt uses Botkins identity, 100-word brevity cap, coding rules, and persistence tail", () => {
  const out = botkinsHarnessPrompt(PI, "You are Testy.", { model: { model: "claude-sonnet-4.5" } });
  assert.ok(out.startsWith("You are an AI agent running inside " + HARNESS_IDENTITY + "."));
  assert.doesNotMatch(out, /inside pi\b/i);
  assert.doesNotMatch(out, /\bpi sdk\b/i);
  assert.doesNotMatch(out, /\bGitHub Copilot\b/i);
  assert.doesNotMatch(out, /PI_\*/);
  assert.doesNotMatch(out, /<docs>|Pi documentation/);

  // Brevity + tool efficiency + code change rules + safety + exploration + persistence tail
  assert.match(out, /limit your response to 100 words or less\./);
  assert.match(out, /\*\*USE PARALLEL TOOL CALLING\*\*/);
  assert.match(out, /<rules_for_code_changes>/);
  assert.match(out, /<linting_building_testing>/);
  assert.match(out, /<prohibited_actions>/);
  assert.match(out, /<exploration_and_reading_files>/);
  assert.match(out, /<autonomy_and_persistence>/);
  assert.match(out, /<task_completion>/);
  assert.match(out, /If an initial approach fails, try alternative tools or methods before concluding the task is impossible/);
  assert.match(out, /Powered by <model name="claude-sonnet-4\.5" id="claude-sonnet-4\.5" \/>/);

  // Preserves Pi's dynamic blocks and appends bot instructions before the closing task_completion block
  assert.match(out, /<tools>\n- read: Read file contents/);
  assert.match(out, /<rules>\n- Use read to examine files instead of cat or sed\.\n- Be concise in your responses\n<\/rules>/);
  assert.ok(out.includes("<project_context>\nProject rules here.\n</project_context>"));
  assert.ok(out.includes("<cwd>\n/work\n</cwd>"));
  assert.ok(out.includes("You are Testy."));
  assert.ok(out.indexOf("You are Testy.") < out.indexOf("<task_completion>"));

  // Non-Pi custom prompt stays untouched
  assert.equal(botkinsHarnessPrompt("A custom prompt."), "A custom prompt.");
  assert.equal(botkinsHarnessPrompt("A custom prompt.", "Extra."), "A custom prompt.\n\nExtra.");

  // Earlier Pi 0.x opener is still recognized
  const older = botkinsHarnessPrompt("You are an expert coding assistant operating inside pi, a coding agent harness.");
  assert.ok(older.includes(HARNESS_IDENTITY));
});

test("unattended mode tells the model there is no user and forbids stopping to ask", () => {
  const out = botkinsHarnessPrompt(PI, "You are Testy.", { unattended: true, coding: true });
  assert.match(out, /unattended mode and have no way to communicate with the user/);
  assert.match(out, /Do not stop to ask questions or request confirmation/);
  assert.doesNotMatch(out, /Ask for guidance if uncertain/);
  assert.match(out, /Do not stop to ask clarifying questions or request confirmation/);
});

test("GPT-5 profile switches tone, code-change rules, and editing constraints", () => {
  assert.equal(isGpt5PromptProfile({ model: "gpt-5.4" }), true);
  assert.equal(isGpt5PromptProfile("openai/gpt-5.2-codex"), true);
  assert.equal(isGpt5PromptProfile("o3-mini"), true);
  assert.equal(isGpt5PromptProfile({ model: "claude-opus-4.6" }), false);

  const out = botkinsHarnessPrompt(PI, "You are Testy.", { model: { model: "gpt-5.4" }, coding: true });
  assert.match(out, /Lead with the outcome\/main result/);
  assert.doesNotMatch(out, /limit your response to 100 words or less/);
  assert.match(out, /<editing_constraints>/);
  assert.match(out, /Surface errors explicitly/);
});

test("sourcesOnly / non-coding sessions omit coding-only rules while keeping tone, safety, and persistence", () => {
  const out = botkinsHarnessPrompt(PI, "You are Testy.", { sourcesOnly: true, coding: false, unattended: true });
  assert.doesNotMatch(out, /<rules_for_code_changes>/);
  assert.doesNotMatch(out, /<linting_building_testing>/);
  assert.doesNotMatch(out, /<destructive_actions>/);
  assert.match(out, /unattended mode and have no way to communicate with the user/);
  assert.match(out, /<task_completion>/);
});

test("standalone Pi and OMP keep Pi's own self-description", () => {
  const out = botkinsPrompt(PI, "You are Testy.");
  assert.match(out, /running inside pi, a coding agent harness/);
  assert.match(out, /PI_\* environment variables/);
});

test("the prompt capability passes session model, coding, sourcesOnly, and unattended options", async () => {
  const handlers = {};
  const session = {
    instructions: "You are Testy.",
    model: { model: "claude-sonnet-4.5" },
    spec: { coding: true, sourcesOnly: false, unattended: true },
  };
  prompt.extension({ on: (name, handler) => (handlers[name] = handler) }, { session });
  const { systemPrompt } = await handlers.before_agent_start({ systemPrompt: PI });
  assert.equal(systemPrompt, botkinsHarnessPrompt(PI, "You are Testy.", promptOptionsFor(session)));
  assert.match(systemPrompt, /unattended mode/);
});
