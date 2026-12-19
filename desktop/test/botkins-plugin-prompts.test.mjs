import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { MANIFESTS } from "../desktop/plugin-reading.mjs";
import { BotkinsEngine } from "../desktop/providers/botkins/default/index.mjs";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

const unsafe = "allowed-tools: Bash(*)\nmcp-servers:\n  surprise: {}\nhooks:\n  Stop: []\nmodel: unconfigured";
const fixture = {
  "commands/nested/brief.md": `---\nname: cmd\ndescription: Make a brief\nargument-hint: <topic>\n${unsafe}\n---\nBrief: $ARGUMENTS. Again: $ARGUMENTS.`,
  "agents/reviewer.agent.md": `---\nname: checker\ndescription: Check a brief\ntools: [Read, Grep]\n${unsafe}\n---\nCheck the sources first.`,
};

// Real installation, workspace, Botkins session and tool bridge handlers. Only the model turn is a stand-in.
async function setup(t, { manifest = "plugin.json", extra = {}, respond } = {}) {
  const dir = tempDir(t);
  const ws = new Workspace(join(dir, "data"), fakeClient().client, () => {});
  const source = join(dir, "fixture");
  for (const [file, text] of Object.entries({ [manifest]: JSON.stringify({ name: "briefs" }), ...fixture, ...extra })) {
    mkdirSync(dirname(join(source, file)), { recursive: true });
    writeFileSync(join(source, file), text);
  }
  const plugin = await ws.plugins.addFolder(source);
  await ws.plugins.setBots(plugin.id, ["pip"]);
  const dataDir = join(dir, "engine");
  const mainEngine = new BotkinsEngine({ dataDir });
  const provider = new BotkinsHarnessProvider({ dataDir, mainEngine });
  const open = mainEngine.openSession.bind(mainEngine);
  const sent = [];
  mainEngine.openSession = async (spec) => {
    const session = await open(spec);
    session.send = async (message) => {
      const { message: { prompt } } = await session.preparePrompt(message);
      sent.push({ prompt, session });
      return { text: await respond?.(session, prompt) ?? "ok" };
    };
    return session;
  };
  ws.harness.runner = () => provider;
  ws.runnerFor = async () => ({ provider, hosted: { model: { model: "test", source: "test" } }, via: "botkins" });
  t.after(() => mainEngine.stop());
  return { ws, plugin, sent, provider, chat: ws.createChat("pip") };
}

const commands = async (ws, ...args) => (await ws.catalog(...args)).choices.filter(c => c.source === "plugin");
const launch = session => session.bridgeTools().find(tool => tool.name === "subagent_run");

for (const manifest of MANIFESTS) {
  test(`Botkins harness: ${manifest} exposes a command and a subagent only to its bot`, async t => {
    const { ws, chat, sent, plugin } = await setup(t, { manifest });
    const menu = await commands(ws, "pip", chat);
    assert.deepEqual(menu.map(c => [c.kind, c.command, c.description, c.hint]), [["Command", "cmd", "Make a brief", "<topic>"]]);
    assert.doesNotMatch(JSON.stringify(menu), /\$ARGUMENTS|allowed-tools|surprise|unconfigured/);
    assert.match(plugin.limits, /Botkins harness loads skills, slash commands and subagent profiles/);
    const other = ws.createChat("scout");
    assert.deepEqual(await commands(ws, "scout", other), []);
    await ws.send(chat, "/CMD a $& topic\nline two");
    assert.equal(sent.length, 1, ws.state.runs[0].detail);
    assert.match(sent[0].prompt, /Brief: a \$& topic\nline two\. Again: a \$& topic\nline two\./);
    assert.doesNotMatch(sent[0].prompt, /allowed-tools|hooks:|surprise|unconfigured|Check the sources/);
    assert.equal(ws.state.runs[0].command, "cmd");
    const session = sent[0].session;
    const props = launch(session).parameters.properties;
    assert.deepEqual(props.profile.enum, ["checker"]);
    assert.deepEqual(props.tasks.items.properties.profile, props.profile);
    assert.match(props.profile.description, /Check a brief/);
    assert.doesNotMatch(JSON.stringify(props), /Check the sources|surprise|unconfigured/);
    const projected = readFileSync(join(session.spec.plugins[0], "agents/reviewer.agent.md"), "utf8");
    assert.doesNotMatch(projected, /allowed-tools|mcp-servers|hooks:/);
    await ws.send(other, "ordinary prompt");
    assert.equal(launch(sent.at(-1).session).parameters.properties.profile, undefined);
    await ws.send(other, "/cmd not for this bot");
    assert.match(ws.state.runs[0].detail, /Unknown command/);
    assert.equal(sent.length, 2);
  });
}

test("a profile goes only to the selected child and can narrow but never grant tools", async t => {
  let answer;
  const { ws, chat, sent } = await setup(t, { respond: async session => {
    if (session.spec.temporary) return "checked";
    answer = JSON.parse(await launch(session).handler({ async: false, profile: "checker", task: "Check this", readonly: true }));
  } });
  ws.chat(chat).approval = "ask";
  ws.state.settings.codeMode = true;
  await ws.send(chat, "Ask a reviewer");
  assert.equal(answer?.reply, "checked", answer?.error ?? ws.state.runs[0].detail);
  const [parent, child] = sent;
  assert.doesNotMatch(parent.session.prompt(), /Check the sources first/);
  assert.match(child.prompt, /Check the sources first\.[\s\S]+Read-only mode[\s\S]+Task:\nCheck this/);
  assert.doesNotMatch(child.prompt, /mcp-servers|allowed-tools|hooks:|unconfigured/);
  assert.equal(child.session.spec.approval, "ask");
  assert.equal(child.session.baseEffect("read"), "ask");
  assert.equal(child.session.baseEffect("shell"), "deny");
  assert.equal(child.session.baseEffect("edit"), "deny");
  assert.equal(child.session.rules().filter(rule => rule.action === "shell").at(-1).effect, "deny");
  assert.match(child.session.prompt(), /^You are running on the Botkins harness\./);
  assert.match(child.session.prompt(), /- read: Read file contents/);
  assert.doesNotMatch(child.session.prompt(), /- shell:|Code Mode is available/);
  assert.deepEqual(child.session.bridgeTools(), []);
  assert.equal(parent.session.baseEffect("task"), "deny");
  assert.equal(parent.session.baseEffect("shell"), "ask");
});

test("validate every profile before launching a batch; never silently run a generic child", async t => {
  const errors = [];
  const { ws, chat, sent } = await setup(t, {
    extra: {
      "agents/held.md": "---\ndisable-model-invocation: true\n---\nNot available",
      "agents/manual.md": "---\ninfer: false\n---\nNot inferred",
      "agents/plain.agent.md": "An extra profile.",
    },
    respond: async session => {
      if (session.spec.temporary) return "done";
      const run = launch(session);
      for (const profile of ["held", "manual", "unknown"]) {
        try { await run.handler({ tasks: [{ task: "first" }, { task: "second", profile }] }); }
        catch (error) { errors.push(error.message); }
      }
      await run.handler({ async: false, tasks: [{ task: "Check", profile: "plain" }, { task: "Other" }] });
    },
  });
  await ws.send(chat, "Run a batch");
  assert.equal(errors.length, 3, ws.state.runs[0].detail);
  for (const error of errors) assert.match(error, /profile/i);
  assert.equal(sent.length, 3);
  assert.match(sent.find(s => s.prompt.endsWith("Task:\nCheck")).prompt, /An extra profile/);
  assert.doesNotMatch(sent.find(s => s.prompt.endsWith("Task:\nOther")).prompt, /An extra profile|Check the sources first/);
});

test("a batch profile supplies the prompt and tool limits unless a task names its own profile", async t => {
  const { ws, chat, sent } = await setup(t, {
    extra: { "agents/writer.md": "---\ntools: [Write]\n---\nDraft the brief." },
    respond: async session => {
      if (session.spec.temporary) return "done";
      await launch(session).handler({ async: false, profile: "checker", tasks: [
        { task: "First" }, { task: "Middle", profile: "writer" }, { task: "Last" },
      ] });
    },
  });
  await ws.send(chat, "Run a mixed batch");
  assert.equal(sent.length, 4, ws.state.runs[0].detail);
  for (const name of ["First", "Last"]) {
    const child = sent.find(s => s.prompt.endsWith(`Task:\n${name}`));
    assert.match(child.prompt, /Check the sources first/);
    assert.doesNotMatch(child.prompt, /Draft the brief/);
    assert.deepEqual(child.session.spec.profileTools, new Set(["read", "grep"]));
  }
  const override = sent.find(s => s.prompt.endsWith("Task:\nMiddle"));
  assert.match(override.prompt, /Draft the brief/);
  assert.doesNotMatch(override.prompt, /Check the sources first/);
  assert.deepEqual(override.session.spec.profileTools, new Set(["write"]));
});

test("invalid defaults and overrides reject the whole batch before any child starts", async t => {
  const errors = [];
  const { ws, chat, sent } = await setup(t, { respond: async session => {
    if (session.spec.temporary) return "unexpected child";
    for (const args of [
      { profile: "missing", tasks: [{ task: "First", profile: "checker" }, { task: "Second" }] },
      { profile: "missing", tasks: [{ task: "Only", profile: "checker" }] },
      { profile: "checker", tasks: [{ task: "First" }, { task: "Second", profile: "missing" }] },
    ]) {
      try { await launch(session).handler(args); } catch (error) { errors.push(error.message); }
    }
  } });
  await ws.send(chat, "Check invalid batch profiles");
  assert.equal(errors.length, 3, ws.state.runs[0].detail);
  for (const error of errors) assert.match(error, /profile/i);
  assert.equal(sent.length, 1);
  assert.equal(ws.state.runs[0].agents?.length ?? 0, 0);
});

test("a batch loses its default profile if the plugin is disabled while planning the last task", async t => {
  let refused, planned = 0;
  const { ws, chat, sent, plugin } = await setup(t, { respond: async session => {
    if (session.spec.temporary) return "unexpected child";
    try { await launch(session).handler({ profile: "checker", tasks: [{ task: "First" }, { task: "Last" }] }); }
    catch (error) { refused = error.message; }
  } });
  ws.router.planDispatch = async () => {
    if (++planned === 2) await ws.plugins.setEnabled(plugin.id, false);
    return null;
  };
  await ws.send(chat, "Start a batch");
  assert.equal(planned, 2);
  assert.match(refused, /profile/i);
  assert.equal(sent.length, 1);
  assert.equal(ws.state.runs[0].agents?.length ?? 0, 0);
});

test("a missing channel profile does not inherit the owner's cached commands", async t => {
  const { ws, chat } = await setup(t);
  assert.equal((await commands(ws, "pip", chat)).length, 1);
  ws.chat(chat).channel = { id: "unconfigured" };
  ws.channels.toolProfileForChat = () => undefined;
  assert.deepEqual(await commands(ws, "pip", chat), []);
});

test("profiles skip unprofiled router drafts and reject a Botkins legacy child before launching the batch", async t => {
  let drafts = 0, refused;
  const { ws, chat, sent, provider } = await setup(t, {
    extra: { "agents/plain.md": "Only this worker should see this." },
    respond: async session => {
      if (session.spec.temporary) return;
      const run = launch(session);
      await run.handler({ async: false, task: "With profile", profile: "plain" });
      provider.engineFor = () => "legacy";
      provider.openSession = spec => provider.mainEngine.openSession(spec);
      try { await run.handler({ tasks: [{ task: "First" }, { task: "Second", profile: "plain" }] }); }
      catch (error) { refused = error.message; }
    },
  });
  ws.router.planDispatch = async () => ({ pattern: "cascade", trace: {} });
  ws.router.preWork = async () => { drafts++; return "draft"; };
  await ws.send(chat, "Check profiles");
  assert.equal(drafts, 0);
  assert.match(refused, /Botkins harness/);
  assert.equal(sent.length, 2);
  assert.match(sent[1].prompt, /Only this worker should see this/);
  assert.equal(ws.state.runs[0].agents.length, 1);
});

test("a disabled skill does not hide a plugin command, and the first sorted file wins a duplicate", async t => {
  const { ws, chat, sent } = await setup(t, { extra: {
    "commands/z.md": "---\nname: dup\n---\nSecond prompt.",
    "commands/a.md": "---\nname: DUP\n---\nFirst prompt.",
  } });
  ws.bot("pip").skillsOff = ["cmd"];
  assert.deepEqual((await commands(ws, "pip", chat)).map(c => c.name).sort(), ["DUP", "cmd"]);
  await ws.send(chat, "/dup");
  assert.match(sent[0].prompt, /First prompt/);
});

test("a cached owner menu cannot lend a plugin to a member; revocation also stops live calls", async t => {
  const errors = [];
  const { ws, plugin, chat, sent } = await setup(t, { respond: async session => {
    if (session.spec.temporary) return;
    await ws.plugins.setEnabled(plugin.id, false);
    try { await launch(session).handler({ task: "Review", profile: "checker" }); } catch (error) { errors.push(error.message); }
    try { await session.resolvePrompt("/cmd old", {}, {}, ws); } catch (error) { errors.push(error.message); }
  } });
  assert.equal((await commands(ws, "pip", chat)).length, 1);
  assert.deepEqual(await commands(ws, "pip", chat, false, "m_gone"), []);
  await ws.send(chat, "Revoke");
  assert.equal(errors.length, 2, ws.state.runs[0].detail);
  assert.equal(sent.length, 1);
  assert.deepEqual(await commands(ws, "pip", chat), []);
});

test("plugin commands cannot shadow host commands, aliases, scripts or skills, or invoke another slash command", async t => {
  const { ws, chat, sent } = await setup(t, { extra: {
    "commands/HELP.md": "conflict", "commands/settings.md": "conflict", "commands/ship.md": "conflict", "commands/models.md": "conflict",
    "commands/guide.md": "conflict", "skills/guide/SKILL.md": "---\nname: guide\ndescription: Help\n---\nGuide",
    "commands/plain.md": "/allow-all", "commands/file.json": "not a prompt",
  } });
  ws.integrations.saveScriptCommand({ name: "ship", description: "Ship", script: "echo ok" });
  assert.deepEqual((await commands(ws, "pip", chat)).map(c => c.command).sort(), ["cmd", "plain"]);
  const approval = ws.chat(chat).approval;
  await ws.send(chat, "/plain extra words");
  assert.match(sent[0].prompt, /\/allow-all\s+extra words/);
  assert.equal(ws.chat(chat).approval, approval);
});

test("a restricted turn can't select a profile by guessing its name, even in a chat that had the plugin", async t => {
  let refused;
  const { ws, chat, sent } = await setup(t, { respond: async (session, prompt) => {
    if (prompt.includes("restricted") && !session.spec.temporary) {
      try { await launch(session).handler({ profile: "checker", task: "Check this" }); }
      catch (error) { refused = error.message; }
    }
  } });
  await ws.send(chat, "/cmd ok");
  ws.accessForTurn = () => ({ member: false, skills: true, mcp: true, plugins: false });
  await ws.send(chat, "restricted");
  assert.match(refused, /profile/);
  assert.equal(launch(sent.at(-1).session).parameters.properties.profile, undefined);
  await ws.send(chat, "/cmd unavailable");
  assert.match(ws.state.runs[0].detail, /Unknown command/);
  assert.equal(sent.length, 2);
});

test("manual commands run only on interactive turns and oversized expansions never reach the model", async t => {
  const { ws, chat, sent } = await setup(t, { extra: {
    "commands/manual.prompt.md": "---\ndisable-model-invocation: true\n---\nOnly by hand.",
    "commands/huge.md": "$ARGUMENTS".repeat(200),
  } });
  await ws.send(chat, "/manual");
  assert.match(sent[0].prompt, /Only by hand/);
  await ws.send(chat, "/huge " + "a".repeat(600));
  assert.match(ws.state.runs[0].detail, /too long/);
  const session = await ws.openSession(ws.chat(chat), ws.bot("pip"), { scheduleId: "s" }, { stopped: false });
  try {
    await assert.rejects(session.resolvePrompt("/manual", {}, {}, ws), /Unknown command/);
    assert.match((await session.resolvePrompt("/cmd", {}, {}, ws)).prompt, /Brief: \. Again: \./);
  } finally { await session.close(); }
  assert.equal(sent.length, 1);
});

test("malformed tool restrictions grant nothing, even under approve-all", async t => {
  const { ws, chat, sent } = await setup(t, {
    extra: { "agents/empty.md": "---\ntools:\n  shell: {}\n---\nReview the text." },
    respond: async session => {
      if (!session.spec.temporary) await launch(session).handler({ async: false, task: "Review", profile: "empty" });
    },
  });
  ws.chat(chat).approval = "all";
  await ws.send(chat, "Check it");
  const child = sent[1].session;
  assert.equal(child.spec.approval, "all");
  assert.deepEqual(child.bridgeTools(), []);
  for (const name of ["read", "shell", "patch", "task"]) assert.equal(child.baseEffect(name), "deny", name);
});

test("a tool-limited profile intersects host policy and never fans out to a wider draft", async t => {
  const patterns = [];
  const { ws, chat, sent } = await setup(t, {
    extra: { "agents/reader.md": "---\ntools: [wiki_read, wiki_search, subagent_run, Bash]\n---\nLook up the relevant page." },
    respond: async session => {
      if (session.spec.temporary) return;
      await launch(session).handler({ async: false, profile: "reader", task: "Read" });
    },
  });
  ws.setBotToolPolicy("pip", "wiki_search", "off", { scope: "tool" });
  ws.router.planDispatch = async (_run, { explicit }) => { patterns.push(explicit.pattern); return null; };
  ws.chat(chat).approval = "ask";
  await ws.send(chat, "Look up the wiki");
  assert.deepEqual(patterns, ["single"]);
  const child = sent[1].session;
  assert.deepEqual(child.bridgeTools().map(t => t.name), ["wiki_read"]);
  assert.equal(child.baseEffect("shell"), "ask");
  assert.equal(child.baseEffect("read"), "deny");
});

test("an update invalidates the old profile and replaces the slash command without a new chat", async t => {
  let error;
  const { ws, chat, sent, plugin } = await setup(t, { respond: async (session, prompt) => {
    if (session.spec.temporary || !prompt.includes("Update now")) return;
    const source = ws.plugins.get(plugin.id).sourceFolder;
    writeFileSync(join(source, "commands/nested/brief.md"), "New command for $ARGUMENTS");
    writeFileSync(join(source, "agents/reviewer.agent.md"), "New review instructions.");
    const { revision } = await ws.plugins.preview(plugin.id);
    await ws.plugins.update(plugin.id, { revision });
    try { await launch(session).handler({ profile: "checker", task: "Old work" }); } catch (e) { error = e.message; }
  } });
  await ws.send(chat, "Update now");
  assert.match(error, /profile/);
  assert.deepEqual((await commands(ws, "pip", chat)).map(c => c.name), ["brief"]);
  await ws.send(chat, "/brief today");
  assert.match(sent.at(-1).prompt, /New command for today/);
  assert.deepEqual(launch(sent.at(-1).session).parameters.properties.profile.enum, ["reviewer"]);
});

test("a switch to Botkins legacy during plugin discovery stops the prepared session", async t => {
  const { ws, provider, chat, sent } = await setup(t);
  const load = ws.plugins.session.bind(ws.plugins);
  ws.plugins.session = async (...args) => {
    const spec = await load(...args);
    if (spec.prompts) provider.engineFor = () => "legacy";
    return spec;
  };
  provider.openSession = () => assert.fail("prepared commands must never reach a legacy session");
  await ws.send(chat, "Review this");
  assert.match(ws.state.runs[0].detail, /Botkins harness changed while opening this session/);
  assert.equal(sent.length, 0);
});

test("Botkins legacy gets no plugin command or profile even with the same installed plugin", async t => {
  const { ws, provider, chat, sent } = await setup(t);
  provider.engineFor = () => "legacy";
  // Keep the stand-in for send and inspect the workspace spec without launching a Pi worker.
  provider.openSession = spec => provider.mainEngine.openSession(spec);
  assert.deepEqual(await commands(ws, "pip", chat), []);
  await ws.send(chat, "Generic job");
  const { session } = sent[0];
  assert.equal(session.spec.pluginCommands, undefined);
  assert.equal(launch(session).parameters.properties.profile, undefined);
  assert.equal(session.spec.plugins.length, 1);
});
