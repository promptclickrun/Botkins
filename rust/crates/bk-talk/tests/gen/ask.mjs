// Cases for ask.mjs, approval-fields.mjs, display.mjs, silent-reply.mjs, reasoning-preview.mjs.
import { ASK_PERSON_DESCRIPTION, answersReceipt, answersText, checkQuestionAnswer, cleanOptions, privateQuestion, questionView, restoredQuestion } from "../../../../../desktop/desktop/ask.mjs";
import { actionOf, approvalFields, riskOf } from "../../../../../desktop/desktop/approval-fields.mjs";
import { displayValue } from "../../../../../desktop/desktop/display.mjs";
import { isSilent, mayBeSilent, visibleStream } from "../../../../../desktop/desktop/link/silent-reply.mjs";
import { reasoningPreview } from "../../../../../desktop/desktop/link/reasoning-preview.mjs";
import { one, over, text, variants } from "./common.mjs";

const rich = {
  question: "Pick one?",
  options: [{ label: "A", description: "first", recommended: true, badge: "new" }, { label: "B" }, "C", { label: "A" }, 5, null],
  multiSelect: true,
  header: "Topic",
  summary: "A summary",
  defaultIfSkipped: "A",
  context: [{ heading: "H", text: "t" }, { heading: "T", table: { columns: ["a", "b"], rows: [["1", "2"], ["3"]] } }, { text: "no heading" }],
  links: [{ label: "Docs", url: "https://example.com/docs" }, { label: "Odd", url: "javascript:alert(1)" }, { label: "Mail", url: "mailto:a@b.c" }, { url: "https://x.y" }],
};
const several = {
  question: "Setup",
  questions: [
    { id: "name", question: "Name?", header: "Name" },
    { id: "pick", prompt: "Which?", options: ["x", "y", { label: "z", recommended: true }], allowCustom: false, skippable: true, multiSelect: true },
    { question: "Your password?", description: "d" },
  ],
  defaultIfSkipped: "none",
};
const plain = { question: "Which one?", choices: ["A", "B"], allowFreeform: false };
const single = { questions: [{ id: "q", question: "One?", header: "H", description: "D", options: ["a", "b"], allowCustom: false }] };

const requests = [plain, { question: "Name?" }, { question: 5 }, {}, { question: "" }, { question: "x", choices: [] }, { question: "x", allowFreeform: false }, rich, several, single, { questions: [] },
  { question: text(2000, "q") }, { question: text(2001, "q") }, { question: " " + text(1999, "é") + " " }, { question: "x", options: Array.from({ length: 14 }, (_, i) => ({ label: "o" + i })) },
  { questions: Array.from({ length: 14 }, (_, i) => ({ id: "i" + i, question: "Q" + i })) }, { topic: "T", header: "H", question: "x" }, { question: "x", multiSelect: true, choices: ["a", "b"] },
  { question: "x", multiSelect: true, choices: ["a"] }];
for (const [i, base] of [rich, several, single, plain].entries()) requests.push(...variants(base, 30, 10 + i));

const seenViews = new Set();
const views = requests.map((req) => { try { return questionView(structuredClone(req)); } catch { return null; } }).filter((view) => view && !seenViews.has(JSON.stringify(view)) && seenViews.add(JSON.stringify(view)));
const answers = [{ action: "cancel" }, { action: "answer", value: "A" }, { action: "answer", value: "a" }, { action: "answer", value: " " }, { action: "answer", value: 3 }, { action: "deny" }, {}, { action: "answer", value: "A, B" },
  { action: "answer", value: text(32000) }, { action: "answer", value: text(32001) }, { action: "answer", answers: {} }, { action: "answer", answers: { name: "Bo" } }, { action: "answer", answers: { name: "Bo", pick: "x, y" } },
  { action: "answer", answers: { name: "Bo", pick: "x, q" } }, { action: "answer", answers: { name: "Bo", pick: "", other: "z" } }, { action: "answer", answers: { name: " ", pick: null } }, { action: "answer", answers: [] },
  { action: "answer", answers: { name: 5 } }, { action: "answer", answers: { name: text(32001) } }, { action: "answer", answers: { q: "a" } }, { action: "answer", answers: { q: "zz" } }, { action: "answer", answers: { name: "Bo", pick: "x", "3": "p" } }];

export function cases() {
  const out = [];
  out.push(...over("question_view", requests.map((r) => [r]), questionView));
  out.push(...over("restored_question", views.map((v) => [v]), restoredQuestion));
  out.push(...over("restored_question", requests.slice(0, 20).map((r) => [{ kind: "question", title: "t", choices: ["a"], freeform: true, ...r }]), restoredQuestion));
  out.push(...over("private_question", views.map((v) => [v]), (v) => !!privateQuestion(v)));
  out.push(...over("private_question", ["password", "your PIN", "a pin", "spinning", "API key", "api  key", "tokens", "token-less", "OTP", "two-factor 2fa", "mfa", "Verification code?", "secretary", "passphrase", "private key", "one time code", "access  key"].map((title) => [{ title }]), (v) => !!privateQuestion(v)));
  for (const view of [...views.slice(0, 8), ...views.filter((v) => v.questions).slice(0, 4), ...views.filter((v) => v.options).slice(0, 4)]) for (const answer of answers) out.push(one("check_question_answer", [view, answer], checkQuestionAnswer));
  for (const view of views.filter((v) => v.questions).slice(0, 8)) {
    for (const given of [{}, { name: "Bo" }, { name: "Bo", pick: "x", q: "r" }, { password: "p" }]) {
      out.push(one("answers_text", [view, given], answersText), one("answers_receipt", [view, given], answersReceipt));
    }
  }
  out.push(...over("clean_options", [[null], ["a"], [[]], [["a", "b", "a", " c ", "", { label: "d", badge: text(41), description: text(1001) }]], [Array.from({ length: 13 }, (_, i) => "o" + i)], [[{ label: text(201) }, { label: text(200) }]]], cleanOptions));
  out.push({ f: "ask_person_description", a: [], o: { ok: ASK_PERSON_DESCRIPTION } });
  // approval
  const approvals = [{}, { kind: "shell" }, { kind: "write" }, { kind: "read" }, { kind: "url" }, { kind: "mcp" }, { kind: "mcp", toolName: "srv__tool" }, { kind: "custom-tool", toolName: text(81) }, { kind: "memory" },
    { risk: "high", toolName: " t ", cwd: "/a", host: "h", reason: "r", undo: "u", changes: "c", expiresAt: 5 }, { risk: "extreme" }, { expiresAt: 0 }, { expiresAt: "5" }, { expiresAt: 1.5 }, { action: "do it", kind: "shell" }, { action: text(121) },
    { reason: text(1001), cwd: text(1001), undo: text(1001), changes: text(1001), host: text(121), toolName: text(121) }, { toolName: 5, cwd: [], host: " " }];
  for (const [i, base] of [approvals[9], approvals[16]].entries()) approvals.push(...variants(base, 12, 40 + i));
  out.push(...over("approval_fields", approvals.map((a) => [a]), approvalFields));
  out.push(...over("action_of", approvals.map((a) => [a]), actionOf));
  const risky = [{}, { kind: "read" }, { kind: "url" }, { kind: "write" }, { readOnly: true }, { sandboxEscape: true }, { preview: "rm -rf /tmp/x" }, { preview: "rm -fr x" }, { preview: "rm --recursive --force x" }, { preview: "git push origin main --force" }, { preview: "git push -f" },
    { preview: "DROP TABLE users" }, { preview: "truncate table t" }, { preview: "mkfs.ext4 /dev/x" }, { preview: "dd if=/dev/zero of=x" }, { preview: "git reset --hard" }, { preview: "git clean -fd" }, { preview: "delete the file" }, { preview: "ls -la" }, { preview: 5 }, { kind: "read", preview: "rm -rf x" },
    { kind: "shell", readOnly: true, preview: "cat x" }, { preview: "rm x -rf" }, { preview: "undeleted" }, { preview: "force-push" }, { preview: "git  reset  --hard" }];
  out.push(...over("risk_of", risky.map((r) => [r]), riskOf), one("risk_of", [], riskOf));
  // display
  const shown = [["a", 16000], [{ a: 1, token: "xyz", nested: { password: "p", ok: [1, 2] } }, 16000], [[1, 2, 3], 5], ["x".repeat(20), 10], [null, 16000], [undefined, 16000], [5, 3], [true, 16000], [{ apiKey: "k", "x-api-key": "k", authorization: "Bearer abc", secret: "s", b: [{ privateKey: "p" }] }, 16000],
    [{ a: "é".repeat(30) }, 20], ["", 5], [{}, 5], [[], 5], [{ cookie: "c", Cookie: "c", access_token: "t", refreshToken: "t", clientSecret: "s", PASSWORD: "p" }, 16000]];
  out.push(...over("display_value", shown, displayValue));
  // silent
  const says = ["[SILENT]", " [SILENT] ", "[SILENT]x", "[silent]", "", "[SILEN", "[", "[S", "x", "[SILENT]\n", "\n [SILENT"];
  const notText = [5, null];
  out.push(...over("is_silent", [...says, ...notText].map((t) => [t]), isSilent), ...over("may_be_silent", says.map((t) => [t]), mayBeSilent), ...over("visible_stream", says.map((t) => [t]), visibleStream));
  // reasoning preview
  const thoughts = [[[], undefined], [[{ text: "a" }], undefined], [[{ text: "a", botId: "x" }, { text: "b", botId: "y" }], "x"], [[{ text: "a", botId: "x" }, { text: "b", botId: "y" }], "y"], [[{ text: text(3000) }, { text: text(3000, "b") }], undefined],
    [[{ text: text(4000) }, { text: "z" }], undefined], [[{ text: "" }, { text: "q" }, { text: "" }], undefined], [[{ text: "é".repeat(2500) }, { text: "ö".repeat(2500) }], undefined], [[{ text: text(3999) }, { text: "yy" }], undefined], [[{ text: text(3998) }, { text: "yy" }], undefined], [[{ text: "a" }, { text: "b" }, { text: "c" }], ""]];
  out.push(...over("reasoning_preview", thoughts, reasoningPreview));
  return out.filter(Boolean);
}
