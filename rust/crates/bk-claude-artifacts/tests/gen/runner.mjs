// `runClaudeArtifactCommand` on a stand-in program: what a run reads of the program's output, which permission requests it answers how,
// what it tells the program, and how it ends. The Rust runner plays the same scripts with the same program.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mod, save } from "../lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const URL1 = "https://claude.ai/artifact/AbCdEf123456";
const URL2 = "https://claude.ai/artifact/ZyXwVu987654";
const PRIVATE = "It stays private to you until you share it.";
const line = (value) => JSON.stringify(value);
const ask = (id, tool, input, extra = {}) => line({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, input, ...extra } });
const shown = (content) => line({ type: "user", message: { content: [{ type: "tool_result", content }] } });
const done = (result = "ok") => line({ type: "result", subtype: "success", result });
const publish = (extra = {}) => ({ action: "publish", file_path: "$CWD/artifact.html", title: "T", ...extra });

/** What a script of the stand-in does, and with which operation the run is made. */
export const RUNS = [
  { name: "a publish that is private", operation: "publish", lines: [ask("r1", "Artifact", publish(), { description: PRIVATE }), "WAIT", shown(`Published ${URL1}\nThis artifact is private`), done(URL1), "EXIT:0"] },
  { name: "a publish with no permission asked", operation: "publish", lines: [shown(`Published ${URL1}`), done(URL1), "EXIT:0"] },
  { name: "a publish reported as shared is refused", operation: "publish", lines: [ask("r1", "Artifact", publish(), { description: "It's shared with 2 people." }), "WAIT", done("no"), "EXIT:0"] },
  { name: "a publish whose privacy is unknown is refused", operation: "publish", lines: [ask("r1", "Artifact", publish(), { description: "" }), "WAIT", done("no"), "EXIT:0"] },
  { name: "a second write is refused", operation: "publish", lines: [ask("r1", "Artifact", publish(), { description: PRIVATE }), "WAIT", ask("r2", "Artifact", publish(), { description: PRIVATE }), "WAIT", done(URL1), "EXIT:0"] },
  { name: "a file other than the staged one is refused", operation: "publish", lines: [ask("r1", "Artifact", publish({ file_path: "/etc/passwd" }), { description: PRIVATE }), "WAIT", done("no"), "EXIT:0"] },
  { name: "reading the staged file is allowed, another is not", operation: "publish", lines: [ask("r1", "Read", { file_path: "$CWD/artifact.html" }), "WAIT", ask("r2", "Read", { file_path: "/etc/hosts" }), "WAIT", done("ok"), "EXIT:0"] },
  { name: "another tool is refused", operation: "publish", lines: [ask("r1", "Bash", { command: "rm -rf /" }), "WAIT", ask("r2", "Write", { file_path: "x" }), "WAIT", done("ok"), "EXIT:0"] },
  { name: "an update of the right artifact that is private", operation: "update", expectedUrl: URL1, lines: [ask("r1", "Artifact", { action: "read", url: URL1 }), "WAIT", ask("r2", "Artifact", publish({ url: URL1 }), { description: PRIVATE }), "WAIT", shown(`Updated ${URL1}`), done(URL1), "EXIT:0"] },
  { name: "an update of another artifact is refused", operation: "update", expectedUrl: URL1, lines: [ask("r1", "Artifact", publish({ url: URL2 }), { description: PRIVATE }), "WAIT", done("no"), "EXIT:0"] },
  { name: "an update that reads another artifact is refused", operation: "update", expectedUrl: URL1, lines: [ask("r1", "Artifact", { action: "read", url: URL2 }), "WAIT", done("no"), "EXIT:0"] },
  { name: "an update of a shared artifact is refused", operation: "update", expectedUrl: URL1, lines: [ask("r1", "Artifact", publish({ url: URL1 }), { description: "[shared: someone@example.com]" }), "WAIT", done("no"), "EXIT:0"] },
  { name: "an update with a pinned other target is refused", operation: "update", expectedUrl: URL1, lines: [ask("r1", "Artifact", publish({ url: URL1, __artifactPublishTarget: URL2 }), { description: PRIVATE }), "WAIT", done("no"), "EXIT:0"] },
  { name: "an update asked only by the flag", requirePrivateUpdate: true, expectedUrl: URL1, lines: [ask("r1", "Artifact", publish({ url: URL1 }), { description: PRIVATE }), "WAIT", done(URL1), "EXIT:0"] },
  { name: "an update that never asked", operation: "update", expectedUrl: URL1, lines: [shown(`Updated ${URL1}`), done(URL1), "EXIT:0"] },
  { name: "a list", operation: "list", lines: [ask("r1", "Artifact", { action: "list", scope: "mine", limit: 3 }), "WAIT", shown(`- A — ${URL1}`), done("done"), "EXIT:0"] },
  { name: "a list that does something else", operation: "list", lines: [ask("r1", "Artifact", publish()), "WAIT", done("done"), "EXIT:0"] },
  { name: "a read of the asked artifact", operation: "read", expectedUrl: URL1, lines: [ask("r1", "Artifact", { action: "read", url: URL1, page: true }), "WAIT", shown("<html>page</html>"), done("done"), "EXIT:0"] },
  { name: "a read of another artifact", operation: "read", expectedUrl: URL1, lines: [ask("r1", "Artifact", { action: "read", url: URL2 }), "WAIT", done("done"), "EXIT:0"] },
  { name: "banners, blank lines and lines that are not objects", operation: "list", lines: ["banner: starting", "", "   ", "5", "\"text\"", "[1,2]", "{broken", shown("one"), done("done"), "EXIT:0"] },
  { name: "other requests are not answered", operation: "list", lines: [line({ type: "control_request", request_id: "x", request: { subtype: "hook_callback" } }), line({ type: "control_request", request: { subtype: "can_use_tool", tool_name: "Artifact", input: { action: "list" } } }), "WAIT", done("done"), "EXIT:0"] },
  { name: "a request with no input", operation: "publish", lines: [line({ type: "control_request", request_id: "n", request: { subtype: "can_use_tool", tool_name: "Artifact", input: null } }), "WAIT", done("x"), "EXIT:0"] },
  { name: "tool results that are not text are left out", operation: "list", lines: [line({ type: "user", message: { content: [{ type: "tool_result", content: [{ type: "text", text: "x" }] }, { type: "text", text: "y" }, null, { type: "tool_result", content: "kept" }] } }), line({ type: "user", message: { content: "no list" } }), done("done"), "EXIT:0"] },
  { name: "a failure with a message on the error output", operation: "list", lines: ["ERR:first", "ERR:", "ERR:Login expired  ", "ERR:", "EXIT:3"] },
  { name: "a failure with nothing said", operation: "list", lines: ["EXIT:3"] },
  { name: "a program that ends without a result", operation: "list", lines: [shown("x"), "EXIT:0"] },
  { name: "a failure after a refusal keeps the refusal", operation: "publish", lines: [ask("r1", "Artifact", publish(), { description: "shared with x" }), "WAIT", "ERR:bad", "EXIT:1"] },
  { name: "a failure after the result keeps the result", operation: "list", lines: [done("done"), "ERR:late", "EXIT:2"] },
  { name: "a long error output keeps its end", operation: "list", lines: [...Array.from({ length: 70 }, (_, i) => `ERR:line ${i} ${"x".repeat(80)}`), "EXIT:4"] },
  { name: "output that is slow is waited for", operation: "list", lines: ["SLEEP:0.3", shown("late"), done("done"), "EXIT:0"] },
  { name: "a program that takes too long", operation: "list", timeoutMs: 400, lines: ["SLEEP:5", done("done"), "EXIT:0"] },
];

export default async function () {
  const m = await mod("claude-artifacts.mjs");
  const dir = mkdtempSync(join(tmpdir(), "bk-artifact-runner-"));
  const binary = join(dir, "claude");
  copyFileSync(join(here, "../fixtures/claude-stand-in.sh"), binary);
  chmodSync(binary, 0o755);
  const out = [];
  try {
    for (const [index, run] of RUNS.entries()) {
      const cwd = join(dir, `cwd${index}`);
      mkdirSync(cwd);
      writeFileSync(join(cwd, "artifact.html"), "<p>staged</p>");
      const scenario = join(dir, `scenario${index}.txt`);
      const log = join(dir, `log${index}.txt`);
      writeFileSync(scenario, run.lines.map((text) => text.split("$CWD").join(cwd)).join("\n") + "\n");
      writeFileSync(log, "");
      const env = { PATH: process.env.PATH, SCEN: scenario, LOG: log, HELPER_PID: join(dir, "helper") };
      const options = { binary, args: ["-p"], env, cwd, prompt: `PROMPT ${index}`, timeoutMs: run.timeoutMs ?? 20000, operation: run.operation ?? null, requirePrivateUpdate: run.requirePrivateUpdate ?? false, expectedUrl: run.expectedUrl ?? null };
      let result;
      try {
        result = { r: JSON.parse(JSON.stringify(await m.runClaudeArtifactCommand(options))) };
      } catch (error) {
        result = { err: String(error?.message ?? error) };
      }
      const norm = (text) => text.split(cwd).join("$CWD");
      const answered = readFileSync(log, "utf8").trimEnd().split("\n").map(norm);
      out.push({ name: run.name, run, ...JSON.parse(norm(JSON.stringify(result))), log: answered });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  save("runner", out);
}
