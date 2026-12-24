// Cases for the pure functions of canvas.mjs: todos, attachments, quoted prompts and transcripts.
import { compactionTranscript, earlierConversation, forkSystemMessage, forkTranscript, mainTranscript, mapTodos, quotedPrompt, sdkAttachments, validateAttachments, workSummary } from "../../../../../desktop/desktop/canvas.mjs";
import { literals, one, over, sample, text, variants } from "./common.mjs";

export function cases() {
  const out = [];

  // todos
  const rows = [
    { id: 1, title: "Write tests", status: "Pending" }, { id: "2", title: "", description: "From description", status: "IN_PROGRESS" }, { id: "3", status: "done" }, { title: "No id", status: "blocked" },
    { id: "5", title: "x".repeat(301), status: "failed" }, { id: "6", title: "Canceled", status: "canceled" }, { id: "7", title: "Odd", status: "weird" }, { id: "8", title: "Ctor", status: "constructor" }, { id: "9", title: "Proto", status: "__proto__" },
    { id: 10, title: "Number status", status: 5 }, { id: null, title: "Null id" }, { id: 0, title: "Zero" }, { id: "", title: "" }, { id: "11", title: "Skipped", status: " skipped " }, { id: "12", title: "Abandoned", status: "abandoned" }, { id: "13", title: "Running", status: "running" }, { id: "14", title: "Finished", status: "Finished" },
    { id: "15", title: "tostring", status: "toString" }, { id: "16", title: "hasOwnProperty", status: "hasOwnProperty" }, { id: 17.5, title: "float" }, { id: true, title: "bool" },
  ];
  const deps = [{ todoId: "1", dependsOn: "2" }, { todoId: "1", dependsOn: "3" }, { todoId: "2", dependsOn: 1 }, { todoId: "x", dependsOn: "y" }, { todoId: "3" }];
  out.push(...over("map_todos", [[{ rows, dependencies: deps }], [{ rows }], [{ rows: rows.slice(0, 3), dependencies: deps }], [{ rows: Array.from({ length: 120 }, (_, i) => ({ id: i, title: "t" + i })) }], [{}], [null], [{ rows: [] }], [{ rows: "x" }], [{ rows: [{ id: 1 }], dependencies: "x" }], ...rows.map((r) => [{ rows: [r], dependencies: deps }])], mapTodos));

  // attachments: only paths that every machine has
  const files = ["/", "/dev/null", "/nonexistent/path/file.txt", "relative/path", "", "/tmp", "x".repeat(4097), "/" + "a".repeat(4100), "/etc/hosts/", "/dev/null/"];
  const list = [null, "x", {}, [], Array.from({ length: 10 }, () => "/"), Array.from({ length: 11 }, () => "/"), ["/", "/"], ["/", { path: "/", name: "dup" }], [{ path: "/", name: "  Named  " }], [{ path: "/", name: "n".repeat(250) }], [{ path: "/", name: "   " }], [{ path: "/", name: 5 }], [null], [5], [{}], [{ path: 5 }], [{ name: "x" }], ["/", "/nonexistent/x"], ["/nonexistent/x", "relative"]];
  out.push(...over("validate_attachments", [...files.map((f) => [[f]]), ...files.map((f) => [[{ path: f, name: "N" }]]), ...list.map((l) => [l])], validateAttachments));
  out.push(...over("sdk_attachments", [[null], [[]], [[{ kind: "directory", path: "/a", name: "A" }, { kind: "file", path: "/b" }, { name: "only" }, {}, { kind: "x", path: "/c", name: "C" }]]], sdkAttachments));

  // quoted prompt
  const quotes = [undefined, null, "", "one", "  padded\n\nlines  ", "a\r\nb", "\n", " x ", "multi\nline\n quote", "é\u2028x"];
  out.push(...over("quoted_prompt", quotes.flatMap((q) => ["", "Hi", "multi\nline"].map((p) => [p, q])), quotedPrompt));

  // transcripts
  const msg = (role, textValue, more = {}) => ({ role, text: textValue, ...more });
  const chats = [
    { messages: [] },
    { messages: [msg("user", "Hello"), msg("assistant", "Hi there"), msg("command", "/model"), msg("user", " "), msg("assistant", "", { run: "x" })] },
    { messages: [msg("user", "Look", { attachments: [{ name: "a.png" }, { name: "b.txt" }] }), msg("assistant", "Seen", { runId: "r1" }), msg("user", "Reply", { quote: "  an earlier line\nand more  " })] },
    { messages: [msg("user", "From agent", { from: { type: "agent", name: "Ada", via: "mcp" } }), msg("user", "From agent 2", { from: { agentName: "Bob" } }), msg("user", "From x", { from: "Cy" }), msg("user", "Nope", { from: {} }), msg("assistant", "Switch", { modelSwitch: { from: {}, to: {} } })] },
    { messages: [msg("user", "Long quote", { quote: "q".repeat(500) }), msg("assistant", "A".repeat(50)), msg("user", "B".repeat(40))] },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three"), msg("assistant", "four"), msg("user", "five")], compacted: { through: 2, text: "Earlier: they said hi." } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { through: 9, text: "Too far" } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { through: 1.5, text: "Half" } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { through: -1, text: " Negative " } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { through: 1, text: "" } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { through: "1", text: "Stringy" } },
    { messages: [msg("user", "one"), msg("assistant", "two"), msg("user", "three")], compacted: { text: "No through" } },
    { messages: [msg("user", "one"), msg("assistant", "two")], compacted: "x" },
    { messages: [msg("user", "😀".repeat(40)), msg("assistant", "é".repeat(30))] },
    { messages: [msg("assistant", "Worked", { runId: "r1" }), msg("assistant", "Again", { runId: "r1" }), msg("assistant", "Other", { runId: "r2" }), msg("assistant", "Nothing", { runId: "r3" }), msg("assistant", "Missing", { runId: "r9" })] },
  ];
  const step = (name, more = {}) => ({ name, status: "done", ...more });
  const runs = [
    { id: "r1", steps: [step("edit", { input: JSON.stringify({ path: "/a/b.js" }) }), step("edit", { input: JSON.stringify({ file_path: "/a/c.js" }) }), step("bash", { input: JSON.stringify({ command: "npm test" }) }), step("view", { input: JSON.stringify({ path: "/a/d.js" }) }), step("bash", { input: JSON.stringify({ command: "ls" }) })] },
    { id: "r2", steps: [step("bash", { input: "{bad json" }), step("bash", { input: JSON.stringify({ command: "x".repeat(200) }) }), step("grep", { input: JSON.stringify({ pattern: "p" }) }), step("create", { input: JSON.stringify({ path: "/new.txt" }) })] },
    { id: "r3", steps: [] },
    { id: "", steps: [step("edit")] },
    { steps: [] },
  ];
  for (const chat of chats) {
    const ends = [undefined, 0, 1, 2, 3, 99];
    for (const end of ends.slice(0, chat.compacted ? 6 : 4)) {
      out.push(one("main_transcript", [chat, "Botkins", end ?? null], (c, b, e) => mainTranscript(c, b, e ?? undefined)));
    }
    out.push(one("fork_transcript", [chat.messages, "Botkins", null], (m, b) => forkTranscript(m, b)), one("fork_transcript", [chat.messages, "Bot", 40], forkTranscript), one("fork_transcript", [chat.messages, "Bot", 0], forkTranscript));
    for (const end of ends.slice(0, 5)) {
      out.push(one("compaction_transcript", [chat, "Botkins", end ?? null, runs, null], (c, b, e, r, cap) => compactionTranscript(c, b, { ...(e == null ? {} : { end: e }), runs: r, ...(cap ? { cap } : {}) })));
    }
    out.push(one("compaction_transcript", [chat, "Botkins", null, runs, 200], (c, b, e, r, cap) => compactionTranscript(c, b, { runs: r, cap })), one("compaction_transcript", [chat, "Botkins", null, [], 5], (c, b, e, r, cap) => compactionTranscript(c, b, { runs: r, cap })));
  }
  // a long conversation, on both sides of the caps
  const long = { messages: Array.from({ length: 120 }, (_, i) => msg(i % 2 ? "assistant" : "user", `${i} ` + "w".repeat(i % 7 === 0 ? 300 : 60))), compacted: { through: 30, text: "Summary " + "s".repeat(500) } };
  out.push(one("fork_transcript", [long.messages, "Botkins", null], (m, b) => forkTranscript(m, b)), one("main_transcript", [long, "Botkins", null], (c, b) => mainTranscript(c, b)), one("compaction_transcript", [long, "Botkins", null, [], null], (c, b, e, r) => compactionTranscript(c, b, { runs: r })), one("compaction_transcript", [long, "Botkins", 100, [], 2000], (c, b, e, r, cap) => compactionTranscript(c, b, { end: e, runs: r, cap })));
  for (const t of ["", "x", "line\nline", "é😀"]) out.push(one("earlier_conversation", [t], earlierConversation), one("fork_system_message", [t], forkSystemMessage));

  // work summary
  const kinds = ["bash", "view", "create", "edit", "grep", "web_search", "web_fetch", "ask_user", "task", "update_plan", "skill", "render_card", "today_weather", "unknown", "think", "report_intent", "browser_click", "apply_patch", "ls"];
  const summaries = [[], ...kinds.map((k) => [step(k)]), kinds.map((k) => step(k)), [step("bash"), step("bash"), step("bash")], [step("mcp_thing", { source: "mcp" }), step("mcp_other", { source: "x" })], [step("view"), step("view"), step("edit"), step("bash"), step("bash"), step("grep"), step("web_search")], [step("bash"), step("view"), step("edit"), step("grep"), step("web_search")], [{}], [{ name: null }], [{ name: 5 }], [step("task"), step("task")], [step("update_plan"), step("update_plan")]];
  out.push(...over("work_summary", summaries.map((s) => [s]), workSummary));
  // real texts from the JavaScript test
  const said = literals("canvas.test.mjs", { min: 3, max: 200 });
  out.push(...over("quoted_prompt", sample(said, 12, 4).map((s, i) => [s, i % 2 ? s : "q"]), quotedPrompt));
  return out;
}
