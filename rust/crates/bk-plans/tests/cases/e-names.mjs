import { load, privates, run, write } from "../lib.mjs";

const codex = await privates("providers/codex/index.mjs", ["planName", "signInPage", "fastModes"]);
const claude = await load("providers/claude/index.mjs");
const copilot = await load("providers/copilot/index.mjs");

const plans = ["free", "go", "plus", "pro", "prolite", "team", "business", "enterprise", "edu", "unknown", "", "Custom", "weird plan", null, undefined, 5];
write("names-plan", plans.map((p) => ({ i: p === undefined ? { undefined: true } : p, o: run(() => codex.planName(p)) })));

const urls = ["https://chatgpt.com/auth", "https://auth.openai.com/oauth/authorize?x=1", "http://chatgpt.com/", "https://evilchatgpt.com/", "https://chatgpt.com.evil.com/", "https://OPENAI.COM/", "https://sub.sub.openai.com", "javascript:alert(1)", "not a url", "", "https://openai.com:8443/x", "https://user@chatgpt.com/", "ftp://openai.com"];
write("names-page", urls.map((u) => ({ i: u, o: run(() => codex.signInPage(u)) })));

const tier = (id, name) => ({ id, ...(name !== undefined && { name }) });
const speeds = [
  { model: "gpt-5", serviceTiers: [tier("priority", "Fast"), tier("ultrafast", "Ultra Fast")] },
  { model: "gpt-5", serviceTiers: [tier("x", "Fast"), tier("y", "ultra_fast"), tier("", "fast"), null, {}] },
  { model: "gpt-5", serviceTiers: [] },
  { model: "gpt-5", additionalSpeedTiers: ["fast"] },
  { model: "gpt-5", additionalSpeedTiers: ["slow"] },
  { model: "gpt-5", serviceTiers: [], additionalSpeedTiers: ["fast"] },
  { id: "gpt-6.3-astra", serviceTiers: [tier("ultrafast", "x"), tier("priority")] },
  { model: "openai/gpt-6.3-astra-2026-01-02", serviceTiers: [tier("ultrafast", "x")] },
  { model: "gpt-6.3-astra-high", serviceTiers: [tier("ultrafast", "x")] },
  { model: "gpt-5", serviceTiers: [tier("a", "FAST"), tier("b", "Fast")] },
  {},
];
write("names-fast", speeds.map((m) => ({ i: m, o: run(() => codex.fastModes(m)) })));

const names = [
  { displayName: "Opus 4.1", resolvedModel: "claude-opus-4-1" }, { displayName: "claude-sonnet-4", resolvedModel: "claude-sonnet-4-20250514" },
  { displayName: "Default (recommended)", resolvedModel: "claude-opus-4-5", value: "default" }, { displayName: "Sonnet", resolvedModel: "claude-sonnet-4-5" },
  { displayName: "Opus", resolvedModel: "opus" }, { displayName: "", resolvedModel: "claude-haiku-4-5", value: "haiku" }, { value: "sonnet" },
  { displayName: "Haiku", value: "haiku" }, { displayName: "  ", value: "opus[1m]" }, { displayName: "Sonnet 4.5 (1M)", resolvedModel: "claude-sonnet-4-5" },
  { displayName: "Custom thing", resolvedModel: "custom-model" }, {}, { value: "claude-fable-5-2" }, { displayName: "5.5", resolvedModel: "sonnet" },
];
write("names-claude", names.map((m) => ({ i: m, o: run(() => claude.claudeModelName(m)) })));

const logins = [
  undefined, null, {}, { status: "needs-plaintext-consent" }, { status: "ok" },
  { status: "needs-account-selection", accounts: [{ selectionId: "a", login: "x" }, { selectionId: "b", login: "y" }], login: "y" },
  { status: "needs-account-selection", accounts: [{ selectionId: "a", login: "x" }] },
  { status: "needs-account-selection", accounts: [{ selectionId: "a", login: "x" }, { selectionId: "b", login: "y" }] },
  { status: "needs-account-selection", accounts: [{ login: "x" }, null, { selectionId: "z", login: "q" }], login: "x" },
  { status: "needs-account-selection", accounts: [{ selectionId: "a", login: "x" }, { selectionId: "b", login: "y" }], login: "nobody" },
  { status: "needs-account-selection" }, { status: "needs-account-selection", accounts: [] },
];
write("names-login", logins.map((v) => ({ i: v === undefined ? { undefined: true } : v, o: run(() => copilot.loginAnswer(v)) })));
