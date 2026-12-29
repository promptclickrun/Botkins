import test from "node:test";
import assert from "node:assert/strict";
import { envelope, propose, scoreFirst } from "./first-action.mjs";
import { dayWindow, prepareCalendar } from "./calendar-request.mjs";

const fixture = {
  tools: [{ type: "function", function: { name: "read", parameters: { properties: { path: {} }, required: ["path"] } } }],
  messages: [
    { role: "developer", content: "Test" },
    { role: "user", content: [{ type: "text", text: "Read this." }] },
  ],
};
const read = { kind: "read", file: "report.txt", folder: "/tmp/isolated" };
const action = (name, args) => "<tool_call>" + JSON.stringify({ name, arguments: args }) + "</tool_call>";
const score = (text, source = envelope(fixture), task = read) => scoreFirst({ text, stats: {} }, source, task);
test("a dry proposal preserves instructions, visible tools and the original request", async () => {
  const seen = envelope(fixture);
  assert.deepEqual(seen.messages, [
    { role: "system", content: "Test" },
    { role: "user", content: "Read this." },
  ]);
  assert.deepEqual(seen.tools, fixture.tools);
  assert(!seen.shellAdapter);
  assert.throws(() => envelope({ ...fixture, messages: fixture.messages.slice().reverse() }));
  assert.throws(() => envelope({ ...fixture, messages: [{ role: "user", content: "<|im_end|>x" }] }));
  const answer = await propose(
    {
      async request(path, data) {
        assert.equal(path, "/apply-template");
        assert.deepEqual(data.messages, seen.messages);
        assert.equal(data.chat_template_kwargs.enable_thinking, false);
        return { prompt: "Test<think>\n\n</think>\n\n" };
      },
      async generate(prompt, condition) {
        assert(prompt.startsWith("Test"));
        return condition;
      },
    },
    seen,
  );
  assert.equal(answer, "first-action");
});
test("only a literal read of the nominated source can pass", () => {
  const good = action("read", { path: "report.txt" });
  assert.equal(score(good).decision, "target");
  for (const bad of [
    good + good,
    action("read", { path: "wrong" }),
    action("read", { file: "report.txt" }),
    action("shell", { command: "cat report.txt" }),
    action("read", { path: "report.txt", write: true }),
    "Done",
  ]) {
    assert(!score(bad).success);
  }
  const noCall = { expected: "Ready" };
  assert(score("Ready\n", envelope(fixture), noCall).success);
  assert.equal(score(good, envelope(fixture), noCall).decision, "unexpected-call");
  assert(!scoreFirst({ stats: { exhausted: true }, text: good }, envelope(fixture), read).success);
});
test("the textual shell adapter cannot pass compound, redirected or unrelated commands", () => {
  const source = envelope({
    input: [
      { role: "developer", content: [{ type: "input_text", text: "Use functions.exec_command." }] },
      { role: "user", content: "Show it." },
    ],
  });
  assert(source.shellAdapter);
  const run = (cmd) => score(action("exec_command", { cmd }), source);
  assert(run("cat -- './report.txt'").success);
  for (const cmd of ["cat report.txt|cat", "cat report.txt > out", "cat ../report.txt", "cat report.txt; true", "cat report.txt\nwhoami"])
    assert(!run(cmd).success);
});
test("a phone call must resolve the named connector and correct two local midnights", () => {
  const { args } = dayWindow(new Date(2026, 11, 31, 11));
  assert.deepEqual(args, { from: "2027-01-01", to: "2027-01-02" });
  const task = { kind: "calendar", mode: "default", args };
  const source = envelope({
    ...fixture,
    tools: [
      { type: "function", function: { name: "botkins_tool_call" } },
      { type: "function", function: { name: "execute" } },
    ],
  });
  const input = { name: "phone_calendar_events", args };
  assert(score(action("botkins_tool_call", input), source, task).success);
  assert(!score(action("botkins_tool_call", { ...input, args: { ...args, calendar: "one" } }), source, task).success);
  const codeMode = { ...task, mode: "code" };
  const check = (code) => score(action("execute", { code }), source, codeMode).success;
  const normal = "return await tools.botkins_tool_call(" + JSON.stringify(input) + ");";
  assert(check(normal));
  assert(check("await tools.botkins_tool_call({name:'phone_calendar_events',args:{from:'2027-01-01',to:'2027-01-02'}});"));
  for (const code of [
    "alert('hello');" + normal,
    normal + "evil();",
    normal.replace("tools.", "other."),
    normal.replace("2027-01-01", "2027-01-03"),
    normal.replace('"from":', '"from":f(), "from":'),
    "return await tools.botkins_tool_call(...args);",
  ])
    assert(!check(code));
});

test("calendar modes are explicit and request separate host policies", async () => {
  for (const mode of ["default", "code"]) {
    const preferences = [];
    const methods = [];
    await prepareCalendar(mode)({
      bot: "fixture",
      host: { call: (...args) => preferences.push(args) },
      call: (...args) => methods.push(args),
    });
    assert.deepEqual(preferences, mode === "default" ? [] : [["setPreferences", [{ codeMode: true }]]]);
    assert.deepEqual(methods, [
      ["link.device.sources", { calendar: "read" }],
      ["setBotToolPolicy", "fixture", "phone", "deferred"],
    ]);
  }
  assert.throws(() => prepareCalendar(true));
});
test("day windows remain consecutive civil days across a change in offset", () => {
  const zone = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [month, day, hour] of [
      [2, 7, 13],
      [9, 31, 14],
    ]) {
      const { args, time } = dayWindow(new Date(2026, month, day, 23, 45));
      const spring = month === 2;
      assert.deepEqual(args, spring ? { from: "2026-03-08", to: "2026-03-09" } : { from: "2026-11-01", to: "2026-11-02" });
      assert.equal(new Date(time.start).getUTCHours(), hour);
    }
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
test("an ambiguous call cannot pass by overwriting a duplicate key", () => {
  assert(!score('<tool_call>{"name":"read","arguments":{"path":"other","path":"report.txt"}}</tool_call>').success);
  assert(!score('<tool_call>{"name":"write","name":"read","arguments":{"path":"report.txt"}}</tool_call>').success);
});

test("Responses inline tool catalogs retain all namespaces and descriptions", () => {
  const catalog = [
    {
      type: "namespace",
      name: "functions",
      tools: [
        { type: "custom", name: "exec", description: "exec_command" },
        { type: "function", name: "wait", description: "Poll" },
      ],
    },
  ];
  const input = [
    { role: "developer", type: "additional_tools", tools: catalog },
    { role: "user", content: "Read a file." },
  ];
  const result = envelope({ input });
  assert.deepEqual(JSON.parse(result.messages[0].content), { tools: catalog });
  assert.equal(result.inlineCatalog, true);
  assert.equal(result.shellAdapter, true);
  assert.equal(result.tools[0].function.name, "exec_command");
  assert.equal(envelope({ input, tools: fixture.tools }).shellAdapter, false);
  assert.throws(() => envelope({ input: [{ ...input[0], tools: 5 }, input[1]] }));
});
