import test from "node:test";
import assert from "node:assert/strict";
import { botkinsHarnessPrompt, HARNESS_IDENTITY } from "../desktop/providers/botkins/prompt.mjs";
import { botkinsPrompt } from "../desktop/providers/pi/extension-shared.mjs";
import prompt from "../desktop/providers/botkins/capabilities/prompt.capability.mjs";

// Pi's own prompt, cut short: preamble, then each section in its tag.
const PI = [
  "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.",
  "<tools>\n- read: Read file contents\n- bash: Execute bash commands (ls, grep, find, etc.)\n</tools>",
  "<rules>\n- Use read to examine files instead of cat or sed.\n- You can inspect PI_* environment variables for current model and session details.\n- Be concise in your responses\n</rules>",
  "<docs>\nPi documentation (read only when the user asks about the harness itself, its SDK, extensions, themes, skills, or TUI):\n- Main documentation: /pi/README.md\n</docs>",
  "<cwd>\n/work\n</cwd>",
].join("\n\n");

test("the Botkins harness prompt names the Botkins harness, not Pi", () => {
  const out = botkinsHarnessPrompt(PI, "You are Testy.");
  assert.ok(out.startsWith("You are a coding assistant running inside " + HARNESS_IDENTITY + ". Help users"));
  assert.doesNotMatch(out, /inside pi\b/i);
  assert.doesNotMatch(out, /\bpi sdk\b/i);
  assert.doesNotMatch(out, /PI_\*/);
  assert.doesNotMatch(out, /<docs>|Pi documentation/);
  assert.match(out, /<rules>\n- Use read to examine files instead of cat or sed\.\n- Be concise in your responses\n<\/rules>/);
  assert.ok(out.includes("<cwd>\n/work\n</cwd>") && out.endsWith("\n\nYou are Testy."));
  const older = botkinsHarnessPrompt("You are an expert coding assistant operating inside pi, a coding agent harness.");
  assert.match(older, /operating inside|running inside/);
  assert.ok(older.includes(HARNESS_IDENTITY));
  assert.equal(botkinsHarnessPrompt("A custom prompt."), "A custom prompt.", "a prompt without Pi's wording is as it was");
});

test("standalone Pi and OMP keep Pi's own self-description", () => {
  const out = botkinsPrompt(PI, "You are Testy.");
  assert.match(out, /running inside pi, a coding agent harness/);
  assert.match(out, /PI_\* environment variables/);
});

test("the prompt capability sends the Botkins harness prompt with the bot's instructions", async () => {
  const handlers = {};
  prompt.extension({ on: (name, handler) => (handlers[name] = handler) }, { session: { instructions: "You are Testy." } });
  const { systemPrompt } = await handlers.before_agent_start({ systemPrompt: PI });
  assert.equal(systemPrompt, botkinsHarnessPrompt(PI, "You are Testy."));
});
