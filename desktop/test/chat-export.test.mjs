// Chat transcripts ("chat-export-v1"; desktop/link/chat-export.mjs): one turn per message, labeled
// Human or Agent, in Markdown, plain text and CSV. What these hold to: interim messages, tool calls,
// reactions, Botkins' own notes and silent replies stay out; tools come in only when asked; a group
// chat names each bot; the CSV survives commas, quotes and line breaks; a Main chat's forks.
import test from "node:test";
import assert from "node:assert/strict";
import { CSV_BOM, cardTitle, chatExport, csvCell, exportFileName, exportOptions, plainText, renderTranscript, slugOf, timeIn, transcriptOf } from "../desktop/link/chat-export.mjs";

const at = (hour, minute = 0) => Date.UTC(2026, 11, 4, hour, minute);
const NOW = at(15);
const names = { b1: "Gordie", b2: "Alfie" };
const context = (more = {}) => ({ botName: (id) => names[id] ?? "", personName: (id) => ({ owner: "Colt", m_ana: "Ana" })[id] ?? "", timeZone: "America/Chicago", now: NOW, ...more });

/** A chat with what a turn leaves behind: an interim line, a tool's run, a reaction, a note, a silent reply. */
function chat() {
  return {
    id: "c1",
    title: "Launch plan: Q1",
    botId: "b1",
    messages: [
      { role: "user", text: "Plan the launch.", time: at(9, 21), attachments: [{ name: "brief.pdf", path: "/u/brief.pdf" }] },
      { role: "assistant", text: "Looking at the brief…", interim: true, time: at(9, 22), runId: "r1" },
      { role: "assistant", text: "**Here it is.**\n\n- one\n- two\n\nMEDIA: /out/plan.png", time: at(9, 23), runId: "r1", reactions: [{ actor: "owner", emoji: "👍" }] },
      { role: "command", plain: true, text: "Tools reloaded.", time: at(9, 24) },
      { role: "user", text: "Allow once", receipt: true, answer: { runId: "r1", requestId: "q", kind: "permission", title: "Run" }, time: at(9, 25) },
      { role: "assistant", text: "[SILENT]", time: at(9, 26) },
    ],
  };
}
const runs = [{ id: "r1", chatId: "c1", steps: [{ id: "s1", name: "bash", label: "ls -la ~/launch", status: "done" }, { id: "s2", name: "report_intent", label: "Planning" }, { id: "s3", name: "web_fetch", label: "https://example.com", status: "failed" }] }];

test("a transcript is the conversation: interim lines, tools, reactions, notes, approvals and silence stay out", () => {
  const t = transcriptOf(chat(), context({ runs }));
  assert.equal(t.count, 2);
  assert.deepEqual(t.turns.map((turn) => [turn.index, turn.role, turn.speaker]), [[1, "Human", "Colt"], [2, "Agent", "Gordie"]]);
  assert.deepEqual(t.turns[0].attachments, ["brief.pdf"]);
  assert.deepEqual(t.turns[1].attachments, ["plan.png"], "a MEDIA line is a file named, not a line of text");
  assert.ok(!t.turns[1].text.includes("MEDIA:"));
  assert.equal(t.turns[1].tools, undefined, "no tools unless asked");
  assert.equal(t.turns[0].timestamp, "2026-12-04 3:21 AM -06:00");
  assert.equal(t.turns[0].iso, "2026-12-04T03:21:00-06:00");
  assert.deepEqual(t.bots, ["Gordie"]);
  assert.deepEqual(t.people, ["Colt"]);
  const all = ["md", "txt", "csv"].map((format) => renderTranscript(t, format)).join("\n");
  for (const left of ["Looking at the brief", "Tools reloaded", "Allow once", "[SILENT]", "👍", "ls -la", "report_intent"]) assert.ok(!all.includes(left), left + " is left out");
});

test("Markdown: a header, then a section for each turn, split by ---, with the message's Markdown kept", () => {
  const md = chatExport(chat(), { format: "md", ...context({ runs }) });
  assert.equal(md.name, "launch-plan-q1-2026-12-04.md");
  assert.equal(md.mime, "text/markdown");
  assert.equal(
    md.text,
    [
      "# Launch plan: Q1\n\n- **Bots:** Gordie\n- **People:** Colt\n- **Exported:** 2026-12-04 9:00 AM -06:00\n- **Messages:** 2",
      "### Colt · Human · 2026-12-04 3:21 AM -06:00\n\nPlan the launch.\n\nAttachments: `brief.pdf`",
      "### Gordie · Agent · 2026-12-04 3:23 AM -06:00\n\n**Here it is.**\n\n- one\n- two\n\nAttachments: `plan.png`",
    ].join("\n\n---\n\n") + "\n",
  );
});

test("plain text: [time] Name (Human|Agent): then the text without Markdown, a blank line between turns", () => {
  const txt = chatExport(chat(), { format: "txt", ...context({ runs }) });
  assert.equal(txt.name, "launch-plan-q1-2026-12-04.txt");
  assert.equal(
    txt.text,
    "Launch plan: Q1\n\nBots: Gordie\nPeople: Colt\nExported: 2026-12-04 9:00 AM -06:00\nMessages: 2\n\n" +
      "[2026-12-04 3:21 AM -06:00] Colt (Human):\nPlan the launch.\nAttachments: brief.pdf\n\n" +
      "[2026-12-04 3:23 AM -06:00] Gordie (Agent):\nHere it is.\n\n- one\n- two\nAttachments: plan.png\n",
  );
  assert.equal(plainText("## Title\n> quoted\nSee [the doc](https://x.y), `code` and _this_.\n```js\nconst **a** = 1;\n```"), "Title\nquoted\nSee the doc (https://x.y), code and this.\nconst **a** = 1;");
});

test("CSV: RFC 4180 with a UTF-8 BOM and CRLF; commas, quotes and line breaks stay in one cell", () => {
  const tricky = {
    id: "c2",
    title: "Numbers, \"quotes\"",
    botId: "b1",
    messages: [
      { role: "user", text: "a, b and \"c\"\nsecond line\r\nthird", time: at(10) },
      { role: "assistant", text: "=SUM(A1:A3)", time: at(10, 1), attachments: [{ name: "one,two.csv", path: "/x" }, { name: "three.txt", path: "/y" }] },
      { role: "assistant", text: "  edge spaces  ", time: at(10, 2) },
    ],
  };
  const csv = chatExport(tricky, { format: "csv", ...context() });
  assert.equal(csv.name, "numbers-quotes-2026-12-04.csv");
  assert.ok(csv.text.startsWith(CSV_BOM + "index,timestamp,role,speaker,text,attachments\r\n"));
  assert.equal(
    csv.text.slice(CSV_BOM.length),
    "index,timestamp,role,speaker,text,attachments\r\n" +
      '1,2026-12-04T04:00:00-06:00,Human,Colt,"a, b and ""c""\r\nsecond line\r\nthird",\r\n' +
      "2,2026-12-04T04:01:00-06:00,Agent,Gordie,'=SUM(A1:A3),\"one,two.csv; three.txt\"\r\n" +
      "3,2026-12-04T04:02:00-06:00,Agent,Gordie,edge spaces,\r\n",
  );
  // A tiny RFC 4180 reader takes the file back to its cells.
  const rows = [];
  let row = [], cell = "", quoted = false;
  const body = csv.text.slice(CSV_BOM.length);
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quoted) {
      if (ch === '"' && body[i + 1] === '"') (cell += '"'), i++;
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") row.push(cell), (cell = "");
    else if (ch === "\r" && body[i + 1] === "\n") row.push(cell), rows.push(row), (row = []), (cell = ""), i++;
    else cell += ch;
  }
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.length === 6), "every row has six cells");
  assert.equal(rows[1][4], 'a, b and "c"\r\nsecond line\r\nthird');
  assert.equal(csvCell("-1.5"), "-1.5", "a negative number is a number");
  assert.equal(csvCell("@here"), "'@here");
});

test("--include-tools: each agent turn's tool calls as short lines, bookkeeping left out", () => {
  const t = transcriptOf(chat(), context({ runs, includeTools: true }));
  assert.deepEqual(t.turns[1].tools, [{ name: "bash", label: "ls -la ~/launch" }, { name: "web_fetch", label: "https://example.com", status: "failed" }]);
  assert.match(renderTranscript(t, "md"), /Tools:\n- `bash` ls -la ~\/launch\n- `web_fetch` https:\/\/example\.com \(failed\)/);
  assert.match(renderTranscript(t, "txt"), /\n {2}\[tool\] bash: ls -la ~\/launch\n {2}\[tool\] web_fetch: https:\/\/example\.com \(failed\)\n/);
  const csv = renderTranscript(t, "csv");
  assert.ok(csv.includes("index,timestamp,role,speaker,text,attachments,tools\r\n"));
  assert.ok(csv.includes('"bash: ls -la ~/launch\r\nweb_fetch: https://example.com (failed)"'));
  // Tools are told once for a run, even when the run left two replies.
  const twice = chat();
  twice.messages.push({ role: "assistant", text: "And one more thing.", time: at(9, 30), runId: "r1" });
  assert.equal(transcriptOf(twice, context({ runs, includeTools: true })).turns.filter((turn) => turn.tools).length, 1);
});

test("a group chat names each bot, and each person by their own name", () => {
  const group = {
    id: "g1",
    title: "Team sync",
    botId: "b1",
    botIds: ["b1", "b2"],
    messages: [
      { role: "user", text: "Status?", time: at(12) },
      { role: "assistant", botId: "b1", text: "Home is fine.", time: at(12, 1) },
      { role: "assistant", botId: "b2", text: "Builds are green.", time: at(12, 2) },
      { role: "user", text: "Thanks both.", time: at(12, 3), author: { memberId: "m_ana", name: "Ana (old)" } },
      { role: "user", text: "From Gordie to Alfie", time: at(12, 4), from: { kind: "bot", botId: "b1", name: "Gordie", via: "teamwork" } },
    ],
  };
  const t = transcriptOf(group, context());
  assert.deepEqual(t.turns.map((turn) => turn.role + ":" + turn.speaker), ["Human:Colt", "Agent:Gordie", "Agent:Alfie", "Human:Ana", "Agent:Gordie"]);
  assert.deepEqual(t.bots, ["Gordie", "Alfie"]);
  assert.deepEqual(t.people, ["Colt", "Ana"]);
  assert.equal(t.group, true);
  const md = renderTranscript(t, "md");
  assert.match(md, /- \*\*Bots:\*\* Gordie, Alfie\n- \*\*People:\*\* Colt, Ana\n/);
  assert.match(md, /### Alfie · Agent · 2026-12-04 6:02 AM -06:00\n\nBuilds are green\./);
});

test("a routine's prompt is nobody's message; a card is one line; text that only repeats a card is not repeated", () => {
  const routine = {
    id: "r",
    title: "Morning brief",
    botId: "b1",
    messages: [
      { role: "user", text: "Write the brief.", time: at(13), runId: "auto" },
      { role: "assistant", text: "Today: three meetings", textFromCards: true, time: at(13, 1), runId: "auto", a2uiSurfaces: [{ surfaceId: "s", components: [{ id: "root", component: "Column" }, { id: "t", component: "Text", variant: "h3", text: { "@path": "/title" } }], dataModel: { title: "Thursday, Dec 4" } }] },
      { role: "assistant", text: "Done.\n```card\n{\"title\":\"Weather\"}\n```", time: at(13, 2) },
    ],
  };
  const t = transcriptOf(routine, context({ runs: [{ id: "auto", chatId: "r", scheduleId: "daily" }] }));
  assert.deepEqual(t.turns.map((turn) => [turn.role, turn.text, turn.cards]), [["Agent", "", ["Thursday, Dec 4"]], ["Agent", "Done.", ["Weather"]]]);
  assert.match(renderTranscript(t, "md"), /### Gordie · Agent · 2026-12-04 7:01 AM -06:00\n\n\[Card: Thursday, Dec 4\]/);
  assert.equal(cardTitle({ components: [{ id: "x", component: "Image" }] }), "Card");
});

test("a Main chat exports its active fork, or another by --fork (id or name)", () => {
  const main = {
    id: "m1",
    title: "Main chat",
    botId: "b1",
    main: true,
    activeFork: "f2",
    forks: [{ id: "original", name: "Original" }, { id: "f2", name: "Fork 2" }],
    messages: [{ role: "user", text: "Fork two speaking", time: at(14) }],
    savedForks: { original: { messages: [{ role: "user", text: "The original", time: at(8) }, { role: "assistant", text: "Hello", time: at(8, 1) }] } },
  };
  const active = transcriptOf(main, context());
  assert.deepEqual(active.turns.map((turn) => turn.text), ["Fork two speaking"]);
  assert.deepEqual(active.fork, { id: "f2", name: "Fork 2", active: true });
  const original = transcriptOf(main, context({ fork: "original" }));
  assert.deepEqual(original.turns.map((turn) => turn.text), ["The original", "Hello"]);
  assert.deepEqual(transcriptOf(main, context({ fork: "Original" })).fork, { id: "original", name: "Original", active: false });
  assert.match(renderTranscript(original, "md"), /- \*\*Fork:\*\* Original\n/);
  assert.throws(() => transcriptOf(main, context({ fork: "nope" })), /no fork "nope"\. Its forks: Original \(original\), Fork 2 \(f2\)\./);
});

test("names, times and options: the slug, the date in the export's zone, a daylight-saving offset, a bad format", () => {
  assert.equal(slugOf("  Café — résumé / Q&A!  "), "cafe-resume-q-a");
  assert.equal(slugOf("🤖"), "chat");
  assert.equal(exportFileName({ title: "x", date: "2026-07-01" }, "csv"), "x-2026-07-01.csv");
  assert.equal(timeIn(Date.UTC(2026, 6, 1, 12), "America/Chicago").label, "2026-07-01 7:00 AM -05:00");
  assert.equal(timeIn(Date.UTC(2026, 6, 1, 12), "Asia/Kolkata").iso, "2026-07-01T17:30:00+05:30");
  assert.equal(timeIn(Date.UTC(2026, 11, 4, 0, 5), "UTC").label, "2026-12-04 12:05 AM +00:00");
  // Late at night in Chicago is the next day in UTC: the file is named for the person's day.
  assert.equal(transcriptOf(chat(), context({ now: Date.UTC(2026, 11, 5, 4) })).date, "2026-12-04");
  assert.throws(() => chatExport(chat(), { format: "pdf", ...context() }), /md, txt or csv/);
  assert.throws(() => exportOptions({ timeZone: "Mars/Olympus" }), /time zone is unknown/);
  assert.deepEqual(exportOptions({ format: "csv", includeTools: true, fork: " f2 ", extra: 1 }), { format: "csv", fork: "f2", includeTools: true });
  assert.throws(() => transcriptOf(null), /no longer exists/);
  assert.equal(transcriptOf({ id: "e", title: "", botId: "b1", messages: [] }, context()).title, "Chat");
});

test("the app checks the person again: a member exports only a chat they are in, and never another person's alerts", async () => {
  const { exportChatFor } = await import("../desktop/chat-transcripts.mjs");
  const chats = [
    { id: "mine", title: "Ana's", botId: "b1", createdBy: "m_ana", messages: [{ role: "user", text: "Hi", time: at(9), author: { memberId: "m_ana", name: "Ana" } }] },
    { id: "owners", title: "Owner's", botId: "b1", messages: [{ role: "user", text: "Secret", time: at(9) }, { role: "assistant", text: "An alert for Ana only", alert: { runId: "p" }, proactiveRunId: "p", time: at(9, 1) }] },
    { id: "tmp", title: "Scratch", botId: "b1", temporary: true, messages: [{ role: "user", text: "x" }] },
  ];
  const people = { owners: { createdBy: "owner", invited: [] }, mine: { createdBy: "m_ana", invited: [] } };
  const workspace = {
    state: { chats, bots: [{ id: "b1", name: "Gordie" }], runs: [] },
    teamOf: () => ({ people: [{ id: "owner", name: "Colt" }], members: [{ id: "m_ana", name: "Ana" }] }),
    inChat: (chatId, person) => people[chatId]?.createdBy === person || !!people[chatId]?.invited.includes(person),
  };
  assert.match(exportChatFor(workspace, "mine", { format: "txt", timeZone: "UTC" }, "m_ana").text, /\] Ana \(Human\):\nHi\n$/);
  assert.throws(() => exportChatFor(workspace, "owners", { format: "md" }, "m_ana"), /belongs to the owner or another member/);
  assert.throws(() => exportChatFor(workspace, "tmp", {}, "owner"), /no longer exists/);
  assert.throws(() => exportChatFor(workspace, "gone", {}, "owner"), /no longer exists/);
  assert.throws(() => exportChatFor(workspace, "mine", { format: "rtf" }, "owner"), /md, txt or csv/);
  // The owner looking at a member's chat (Admin mode) gets it as the list shows it: no alerts of others.
  people.owners = { createdBy: "m_ana", invited: [] };
  const seen = exportChatFor(workspace, "owners", { format: "md" }, "owner").text;
  assert.ok(seen.includes("Secret"));
  assert.ok(!seen.includes("An alert for Ana only"));
});

test("review fixes: formulas behind a minus or spaces, group tools per bot, prompts marked on the message, alerts in a saved fork", async () => {
  // A spreadsheet runs "-1+2" and " =1" too; a plain number stays a number.
  for (const formula of ["-1+2", "-A1", " =1", "\t=1", "＝1", "+1+1", "@SUM(A1)", "=HYPERLINK(\"x\")"]) assert.ok(csvCell(formula).replace(/^"/, "").startsWith("'"), JSON.stringify(formula));
  for (const number of ["-1", "+3", "-2.5", "42", "hello", "a-1"]) assert.equal(csvCell(number), number);

  // A group's turn shares one run: each bot's reply keeps its own steps.
  const group = { id: "g", title: "G", botId: "b1", botIds: ["b1", "b2"], messages: [
    { role: "user", text: "Go", time: at(10) },
    { role: "assistant", botId: "b1", text: "One", runId: "r", time: at(10, 1) },
    { role: "assistant", botId: "b2", text: "Two", runId: "r", time: at(10, 2) },
  ] };
  const steps = [{ id: "1", name: "bash", label: "ls", botId: "b1" }, { id: "2", name: "web_fetch", label: "https://a.b", botId: "b2" }];
  const t = transcriptOf(group, context({ includeTools: true, runs: [{ id: "r", chatId: "g", steps }] }));
  assert.deepEqual(t.turns.map((turn) => turn.tools?.map((tool) => tool.name)), [undefined, ["bash"], ["web_fetch"]]);

  // A routine's prompt carries its own mark, so a fork (no run ids) or a prune (no runs) keeps it out.
  const forked = { id: "f", title: "Fork of brief", botId: "b1", messages: [{ role: "user", text: "Write the brief.", automatic: true, time: at(7) }, { role: "assistant", text: "Brief.", time: at(7, 1) }] };
  assert.deepEqual(transcriptOf(forked, context()).turns.map((turn) => turn.role), ["Agent"]);

  // An alert in a saved fork of a member's Main chat is cut too, not only one in the active fork.
  const { exportChatFor } = await import("../desktop/chat-transcripts.mjs");
  const main = {
    id: "m", title: "Main chat", botId: "b1", main: true, createdBy: "m_ana", activeFork: "f2",
    forks: [{ id: "original", name: "Original" }, { id: "f2", name: "Fork 2" }],
    messages: [{ role: "user", text: "Now", time: at(9) }],
    savedForks: { original: { messages: [{ role: "user", text: "Then", time: at(8) }, { role: "assistant", text: "Ana's private alert", alert: { runId: "p" }, proactiveRunId: "p", time: at(8, 1) }] } },
  };
  const workspace = { state: { chats: [main], bots: [{ id: "b1", name: "Gordie" }], runs: [] }, teamOf: () => null, inChat: (_id, person) => person === "m_ana" };
  const owners = exportChatFor(workspace, "m", { format: "md", fork: "original" }, "owner").text;
  assert.ok(owners.includes("Then"));
  assert.ok(!owners.includes("Ana's private alert"), "the owner does not read a member's alert in a saved fork");
  assert.ok(exportChatFor(workspace, "m", { format: "md", fork: "original" }, "m_ana").text.includes("Ana's private alert"), "Ana reads her own");
});
