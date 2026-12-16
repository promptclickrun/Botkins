import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { tickChatSchedules } from "../desktop/schedules.mjs";
import {
  compileCadence,
  describeCadence,
  FAST_SCHEDULE_WARN_MS,
  MAX_ROUTINES_PER_BOT,
  MIN_ROUTINE_INTERVAL_MS,
  slowEnough,
  zonedTime,
} from "../desktop/routines.mjs";
import { decide, firstLine, inQuietHours } from "../desktop/notify.mjs";
import { usageCsv, usageReport } from "../desktop/usage.mjs";
import { changeSettings, defaultSettings } from "../desktop/preferences.mjs";

function setup(t, respond) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-routines-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const prompts = [];
  const options = [];
  const handlers = new Set();
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit: (event) => handlers.forEach((handler) => handler(event)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      prompts.push(prompt);
      if (respond) await respond(options.at(-1).tools.definitions);
      const messageId = "message:" + prompts.length;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      const content = "Done: " + prompt + "\nmore";
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const client = async () => ({
    createSession: async (opts) => {
      options.push(opts);
      return session;
    },
    resumeSession: async (_id, opts) => {
      if (opts) options.push(opts);
      return session;
    },
    deleteSession: async () => {},
  });
  const open = () => new Workspace(dir, client, () => {}, () => ({ kind: "reject" }));
  return { open, ws: open(), prompts, options };
}
const NY = "America/New_York";
const T0 = Date.UTC(2026, 10, 17, 12); // Tue 2026-11-17 07:00 in New York

test("a widget refresh uses its connected read only and keeps the last snapshot on failure or removal", async t => {
  let attempt = 0;
  let received;
  const { ws, open } = setup(t, async tools => {
    received = tools.map(tool => tool.name).sort();
    const publish = tools.find(t => t.name === "render_widget");
    const events = tools.find(t => t.name === "LocalHub__list_events");
    if (attempt === 1) {
      await events.handler({});
      await publish.handler({ items: [{ label: "Cover review" }] });
    } else if (attempt === 2) {
      await publish.handler({ items: [] });
    } else if (attempt === 3) {
      await events.handler({});
      await publish.handler({ items: [] });
    } else {
      await events.handler({});
      ws.panels.widgets.save(chat.id, card.id, { remove: true, revision: card.widget.revision }, "owner");
      await publish.handler({ items: [{ label: "Late" }] });
    }
  });
  const host = ws.integrations.saveServer({ name: "LocalHub", type: "http", url: "https://hub.internal.example/mcp", enabled: true });
  const server = ws.integrations.servers.find(s => s.id === host);
  const catalog = ["list.events", "change_event"].map(name => ({ name, annotations: { readOnlyHint: name === "list.events" }, inputSchema: { type: "object", properties: {} } }));
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), catalog);
  ws.mcpApps.connected = async () => ({ list: catalog, call: async () => ({
    content: [{ type: "text", text: "Cover review" }],
    ...(attempt === 3 && { structuredContent: { ok: false, error: "Account unavailable" } }),
  }) });
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "draft", status: "Completed", steps: [], botId: "pip", chatId: chat.id, time: Date.now() };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  const tool = ws.panels.tools(ws.bot("pip"), chat, run, task).find(t => t.name === "render_widget");
  const draft = { kind: "list", title: "Calendar", source: "Office", refresh: "Read event titles.", items: [{ label: "First draft" }] };
  await tool.handler({ ...draft, icon: { name: "calendar" }, readTool: "mcp__LocalHub__list.events" });
  await tool.handler({ ...draft, readTool: "botkins_LocalHub__list_events" });
  assert.equal(run.cards[0].widget.readTool, run.cards[1].widget.readTool);
  ws.active.delete(chat.id);
  const card = run.cards[0];
  const routines = ws.panels.routines;
  assert.equal(routines.list().length, 0);
  ws.panels.widgets.save(chat.id, card.id, { title: "Agenda", style: "ink", size: "large", showNotes: false, showJoin: false, revision: 0, everyMinutes: 60 }, "owner");
  const [{ chat: refresh, entry }] = routines.list();
  assert.equal(entry.notify, false);
  attempt++;
  await routines.run(refresh.id);
  assert.deepEqual(received, ["LocalHub__list_events", "render_widget"], ws.state.runs[0].detail);
  const [saved] = ws.snapshot().homeWidgets;
  assert.deepEqual(saved.items, [{ label: "Cover review" }], ws.state.runs[0].detail);
  assert.equal(saved.refresh, undefined);
  assert.equal(ws.state.runs[0].noOutput, true);
  assert.equal(saved.icon.name, "calendar");
  assert.deepEqual(open().snapshot().homeWidgets[0], saved);
  attempt++;
  await routines.run(refresh.id);
  assert.deepEqual(ws.snapshot().homeWidgets[0], { ...saved, stale: true });
  attempt++;
  await routines.run(refresh.id);
  assert.equal(ws.state.runs[0].status, "Needs you");
  assert.deepEqual(ws.snapshot().homeWidgets[0], { ...saved, stale: true });
  routines.setEnabled(refresh.id, null, false);
  assert.equal(card.widget.everyMinutes, 0);
  routines.setEnabled(refresh.id, null, true);
  assert.equal(card.widget.everyMinutes, 60);
  attempt++;
  await routines.run(refresh.id);
  assert.equal(entry.enabled, false);
  assert.deepEqual(ws.snapshot().homeWidgets, []);
  assert.equal(card.widget.items[0].label, "Cover review");
});

test("a scheduled tree refresh can change only validated data, even if the widget is removed during drawing", async t => {
  const layout = Object.fromEntries(['small', 'medium', 'large'].map(family => [family, { type: 'Text', padding: 14, text: '{{count}} left' }]));
  layout.medium = { type: 'ZStack', alignment: 'center', background: '#000000', foreground: '#ffffff', children: [
    { type: 'Bar', value: '{{count}}', max: 20, thickness: 16, track: '#000000' }, layout.medium,
  ] };
  let request, inFlight, fields, result;
  const { ws, open } = setup(t, async tools => {
    const read = tools.find(t => t.name === 'Depot__list_stock');
    const publish = tools.find(t => t.name === 'render_widget');
    fields = publish.parameters;
    if (request !== 'no read') await read.handler({});
    const pending = publish.handler(request === 'no read' ? { data: { count: 2 } } : request);
    inFlight?.();
    result = await pending;
  });
  const id = ws.integrations.saveServer({ name: 'Depot', type: 'http', url: 'https://depot.example/mcp', enabled: true });
  const server = ws.integrations.servers.find(s => s.id === id);
  const catalog = [{ name: 'list_stock', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } }];
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), catalog);
  ws.mcpApps.connected = async () => ({ list: catalog, call: async () => ({ content: [{ type: 'text', text: '7 remaining' }] }) });
  const chat = ws.chat(ws.createChat('pip'));
  const run = { id: 'stock', status: 'Completed', steps: [], botId: 'pip', chatId: chat.id, time: Date.now() };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  const tool = ws.panels.tools(ws.bot('pip'), chat, run, task).find(t => t.name === 'render_widget');
  const proof = await tool.handler({ title: 'Stock', data: { count: 3 }, layout, source: 'Depot', readTool: 'Depot__list_stock', refresh: 'Map remaining to count.' });
  await tool.handler({ reviewId: JSON.parse(proof.content[0].text).reviewId });
  ws.active.delete(chat.id);
  const [card] = run.cards;
  const save = options => ws.panels.widgets.save(chat.id, card.id, options, 'owner');
  save({ title: 'Stock', style: 'ink', size: 'medium', showNotes: false, showJoin: false, revision: 0, everyMinutes: 60 });
  const { routines } = ws.panels;
  const [{ chat: refresh, entry }] = routines.list();
  assert.match(entry.prompt, /only the new data/);
  const before = card.widget;
  request = { data: { count: 7 } };
  await routines.run(refresh.id);
  assert.deepEqual(fields.required, ['data']);
  assert.deepEqual(Object.keys(fields.properties), ['data']);
  assert.deepEqual(card.widget.data, request.data, ws.state.runs[0].detail);
  assert.deepEqual(card.widget.layout, layout);
  assert.equal(card.widget.revision, before.revision);
  assert.equal(card.widget.drawing.faces.small.layers[0].text, '7 left');
  assert.deepEqual(card.widget.items, [{ label: '7 left' }]);
  assert.deepEqual(open().panels.widgets.saved.get(card.id).widget, card.widget);
  const good = card.widget;
  // Only the reading changes. The longer bar now runs behind the text.
  request = { data: { count: 18 } };
  await routines.run(refresh.id);
  assert.equal(result.resultType, 'failure');
  assert.match(result.textResultForLlm, /medium.*contrast.*Bar/);
  assert.equal(result.binaryResultsForLlm, undefined);
  assert.deepEqual(card.widget, { ...good, stale: true });
  for (request of ['no read', { data: { count: 9 }, layout: {} }, { data: {} }, { data: { count: 'W'.repeat(60) } }]) {
    await routines.run(refresh.id);
    assert.deepEqual(card.widget, { ...good, stale: true });
  }
  request = { data: { count: 4 } };
  inFlight = () => save({ remove: true, revision: card.widget.revision });
  await routines.run(refresh.id);
  assert.equal(entry.enabled, false);
  assert.equal(card.widget.data.count, 7);
  assert.deepEqual(ws.snapshot().homeWidgets, []);
});

test("cadences compile to cron or a one-time instant in the routine's time zone", () => {
  assert.equal(compileCadence({ kind: "daily", time: "9:05" }, NY, T0).cron, "5 9 * * *");
  assert.equal(compileCadence({ kind: "weekdays", time: "09:00" }, NY, T0).cron, "0 9 * * 1-5");
  const weekly = compileCadence({ kind: "weekly", time: "18:30", days: ["fri", 1, "mon"] }, NY, T0);
  assert.equal(weekly.cron, "30 18 * * 1,5");
  assert.deepEqual(weekly.cadence.days, [1, 5]);
  assert.equal(weekly.recurring, true);
  assert.equal(new Date(weekly.nextAt).toISOString(), "2026-11-20T23:30:00.000Z");
  const once = compileCadence({ kind: "once", date: "2026-11-18", time: "09:00" }, NY, T0);
  assert.equal(once.recurring, false);
  assert.equal(once.cron, undefined);
  assert.equal(new Date(once.nextAt).toISOString(), "2026-11-18T14:00:00.000Z");
  assert.equal(compileCadence({ kind: "custom", cron: "*/15  *  * * *" }, "UTC", T0).cron, "*/15 * * * *");
  assert.throws(() => compileCadence({ kind: "once", date: "2026-11-17", time: "06:00" }, NY, T0), /future/);
  assert.throws(() => compileCadence({ kind: "once", date: "2026-02-30", time: "06:00" }, NY, T0), /doesn't exist/);
  assert.throws(() => compileCadence({ kind: "daily", time: "25:00" }, NY, T0), /24-hour/);
  assert.throws(() => compileCadence({ kind: "weekly", time: "09:00", days: [] }, NY, T0), /at least one day/);
  assert.throws(() => compileCadence({ kind: "custom", cron: "* * *" }, NY, T0), /five cron fields/);
  assert.throws(() => compileCadence({ kind: "hourly" }, NY, T0), /Choose Once/);
  assert.throws(() => compileCadence({ kind: "daily", time: "09:00" }, "Mars/Olympus", T0), /time zone/);
  // The computer's zone is the default.
  assert.equal(compileCadence({ kind: "daily", time: "09:00" }, undefined, T0).timezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
  assert.equal(describeCadence(weekly.cadence), "Weekly on Mon, Fri at 6:30 PM");
  assert.equal(describeCadence({ kind: "weekdays", time: "09:00" }), "Weekdays at 9:00 AM");
  assert.equal(describeCadence(once.cadence), "Once on 2026-11-18 at 9:00 AM");
});

test("daily and one-time cadences keep the local hour across DST changes", () => {
  // DST starts 2026-03-08 in New York: 9:00 is 14:00Z before and 13:00Z after.
  const before = compileCadence({ kind: "daily", time: "09:00" }, NY, Date.UTC(2026, 2, 7, 0));
  assert.equal(new Date(before.nextAt).toISOString(), "2026-03-07T14:00:00.000Z");
  const after = compileCadence({ kind: "daily", time: "09:00" }, NY, Date.UTC(2026, 2, 8, 15));
  assert.equal(new Date(after.nextAt).toISOString(), "2026-03-09T13:00:00.000Z");
  assert.equal(new Date(zonedTime("2026-03-09", "09:00", NY)).toISOString(), "2026-03-09T13:00:00.000Z");
  assert.equal(new Date(zonedTime("2026-11-02", "09:00", NY)).toISOString(), "2026-11-02T14:00:00.000Z");
  assert.equal(new Date(zonedTime("2026-07-01", "09:00", "Europe/Berlin")).toISOString(), "2026-07-01T07:00:00.000Z");
  // 02:30 doesn't exist on 2026-03-08; it lands within an hour of it.
  const gap = zonedTime("2026-03-08", "02:30", NY);
  assert.ok(Math.abs(gap - Date.UTC(2026, 2, 8, 7, 0)) <= 3600000);
});

test("create, edit, pause, resume, duplicate and delete a routine", async (t) => {
  const { ws } = setup(t);
  const r = ws.panels.routines;
  assert.throws(() => r.create({ botId: "pip", name: "x".repeat(81), prompt: "Hi", cadence: { kind: "daily", time: "09:00" } }, T0), /80/);
  assert.throws(() => r.create({ botId: "pip", name: "Inbox", prompt: "x".repeat(4001), cadence: { kind: "daily", time: "09:00" } }, T0), /4,000/);
  assert.throws(() => r.create({ botId: "nobody", name: "Inbox", prompt: "Hi", cadence: { kind: "daily", time: "09:00" } }, T0), /Unknown bot/);
  const id = r.create({ botId: "pip", name: "Inbox", prompt: "Remind me to review my inbox.", cadence: { kind: "weekdays", time: "09:00" }, timezone: NY }, T0);
  const chat = ws.chat(id);
  assert.equal(chat.title, "Routine · Inbox");
  const entry = chat.schedules[0];
  assert.deepEqual(
    { routine: entry.routine, enabled: entry.enabled, createdAt: entry.createdAt, recurring: entry.recurring, cron: entry.cron, timezone: entry.timezone },
    { routine: true, enabled: true, createdAt: T0, recurring: true, cron: "0 9 * * 1-5", timezone: NY },
  );
  assert.equal(new Date(entry.nextAt).toISOString(), "2026-11-17T14:00:00.000Z");

  r.update(id, { name: "Inbox sweep", cadence: { kind: "weekly", time: "10:00", days: ["mon"] } }, T0);
  assert.equal(chat.title, "Routine · Inbox sweep");
  assert.equal(entry.cron, "0 10 * * 1");
  assert.equal(entry.prompt, "Remind me to review my inbox.");

  r.setEnabled(id, null, false);
  assert.equal(entry.enabled, false);
  tickChatSchedules(ws, entry.nextAt + 1);
  assert.equal(ws.state.runs.length, 0, "a paused routine never ticks");
  const later = entry.nextAt + 7 * 86400000;
  r.setEnabled(id, null, true, later);
  assert.ok(entry.nextAt > later, "resuming moves the next run past now");

  const copy = r.duplicate(id, "scout", T0);
  assert.equal(ws.chat(copy).botId, "scout");
  assert.equal(ws.chat(copy).schedules[0].name, "Inbox sweep");
  assert.equal(r.list("scout").length, 1);
  assert.equal(r.list().length, 2);

  await r.remove(id);
  assert.throws(() => ws.chat(id), /Unknown chat/);
  // Deleting the routine chat itself also removes its routine.
  await ws.agents.deleteChat(copy);
  assert.equal(r.list().length, 0);
});

test("the tick runs due routines with scheduleId, finishes one-time routines and skips paused schedules", async (t) => {
  const { ws, prompts } = setup(t);
  const r = ws.panels.routines;
  const id = r.create({ botId: "pip", name: "Stretch", prompt: "Remind me to stretch.", cadence: { kind: "once", date: "2026-11-18", time: "09:00" }, timezone: NY }, T0);
  const plain = ws.chat(ws.createChat("scout"));
  plain.messages.push({ role: "user", text: "earlier" });
  plain.schedules = [{ id: 4, prompt: "Ping", nextAt: 1000, intervalMs: 60000, recurring: true, enabled: false }];
  const due = ws.chat(id).schedules[0].nextAt;
  tickChatSchedules(ws, due);
  assert.equal(ws.state.runs.length, 1, "only the routine ran");
  const run = ws.state.runs[0];
  assert.deepEqual([run.scheduleId, run.trigger, run.title], [1, "scheduled", "Stretch"]);
  await ws.active.get(id).done;
  assert.equal(run.status, "Completed");
  assert.equal(ws.chat(id).title, "Routine · Stretch", "the first run keeps the routine chat title");
  assert.deepEqual(prompts, ["Remind me to stretch."]);
  const entry = ws.chat(id).schedules[0];
  assert.equal(entry.nextAt, null);
  assert.equal(entry.finishedAt, due);
  tickChatSchedules(ws, due + 86400000);
  assert.equal(ws.state.runs.length, 1, "a finished one-time routine does not run again");
  assert.throws(() => r.setEnabled(id, null, true, due + 1), /one-time/);

  // Resuming a plain /every schedule restores it; the tick then runs it.
  r.setEnabled(plain.id, 4, true, 67000);
  assert.equal(plain.schedules[0].nextAt, 121000);
  tickChatSchedules(ws, 121000);
  await ws.active.get(plain.id).done;
  assert.equal(ws.state.runs[0].scheduleId, 4);
  assert.equal(ws.state.runs[0].title, "Scheduled · Ping");
  r.removeSchedule(plain.id, 4);
  assert.equal(plain.schedules.length, 0);

  // Run now records the schedule without moving it.
  const daily = r.create({ botId: "pip", name: "Daily", prompt: "Hello", cadence: { kind: "daily", time: "09:00" }, timezone: NY }, T0);
  const next = ws.chat(daily).schedules[0].nextAt;
  await r.run(daily);
  assert.deepEqual([ws.state.runs[0].scheduleId, ws.state.runs[0].trigger], [1, "manual"]);
  assert.equal(ws.chat(daily).schedules[0].nextAt, next);
});

function activeTurn(ws, chatId, run) {
  const task = { stopped: false };
  ws.active.set(chatId, task);
  return { task, run: { id: "run-" + chatId, chatId, ...run } };
}
const toolMap = (ws, botId, chatId, run, task) =>
  Object.fromEntries(ws.panels.routines.tools(ws.bot(botId), ws.chat(chatId), run, task).map((tool) => [tool.name, tool]));

test("routine tools are scoped to the calling bot and routine runs can't create routines", async (t) => {
  const { ws } = setup(t);
  const pipChat = ws.createChat("pip");
  const a = activeTurn(ws, pipChat, {});
  const pip = toolMap(ws, "pip", pipChat, a.run, a.task);
  assert.deepEqual(Object.keys(pip).sort(), ["routine_create", "routine_delete", "routine_list", "routine_notify_targets", "routine_pause", "routine_resume", "routine_update"]);
  const created = JSON.parse(
    await pip.routine_create.handler({ name: "Inbox", instructions: "Remind the person to review their inbox.", cadence: "weekdays", time: "09:00", timezone: NY }),
  );
  assert.equal(created.cadence, "Weekdays at 9:00 AM");
  assert.equal(ws.chat(created.id).botId, "pip");
  assert.equal(JSON.parse(await pip.routine_list.handler({})).length, 1);
  const updated = JSON.parse(await pip.routine_update.handler({ id: created.id, cadence: "daily", time: "08:15" }));
  assert.equal(updated.cadence, "Daily at 8:15 AM");
  assert.equal(JSON.parse(await pip.routine_pause.handler({ id: created.id })).enabled, false);
  assert.equal(JSON.parse(await pip.routine_resume.handler({ id: created.id })).enabled, true);

  const scoutChat = ws.createChat("scout");
  const b = activeTurn(ws, scoutChat, {});
  const scout = toolMap(ws, "scout", scoutChat, b.run, b.task);
  assert.deepEqual(JSON.parse(await scout.routine_list.handler({})), []);
  await assert.rejects(async () => scout.routine_pause.handler({ id: created.id }), /Unknown routine for this bot/);
  await assert.rejects(async () => scout.routine_delete.handler({ id: created.id }), /Unknown routine for this bot/);
  await assert.rejects(async () => scout.routine_delete.handler({ id: scoutChat }), /Unknown routine/);

  // A routine's own run gets no routine_create, so it can't multiply.
  const c = activeTurn(ws, created.id, { scheduleId: 1, trigger: "scheduled" });
  const inRoutine = toolMap(ws, "pip", created.id, c.run, c.task);
  assert.equal(inRoutine.routine_create, undefined);
  assert.ok(inRoutine.routine_list);
  assert.ok(inRoutine.routine_notify_targets);
  assert.ok(inRoutine.routine_notify, "scheduled routine runs expose routine_notify");
  // A routine can't delete itself mid-run.
  await assert.rejects(async () => inRoutine.routine_delete.handler({ id: created.id }), /Stop the running reply/);
  ws.active.delete(created.id);
  // Panel refreshes get no routine tools; inactive turns are refused.
  assert.equal(ws.panels.routines.tools(ws.bot("pip"), ws.chat(pipChat), { panelId: "p" }, a.task).length, 0);
  a.task.stopped = true;
  await assert.rejects(async () => pip.routine_list.handler({}), /no longer active/);
  b.task.stopped = false;
  ws.active.delete(scoutChat);
  await assert.rejects(async () => scout.routine_list.handler({}), /no longer active/);
  a.task.stopped = false;
  await pip.routine_delete.handler({ id: created.id }).catch(() => {});
});

test("routine notification targeting tools respect privacy, validate targets, and override runs cleanly", async (t) => {
  const { ws } = setup(t);
  const team = {
    roles: [
      { id: "r_member", name: "Member", bots: ["pip"] },
      { id: "r_other", name: "Other", bots: ["scout"] },
    ],
    groups: [
      { id: "g_pip", name: "Pip Team", roleId: "r_member" },
      { id: "g_scout", name: "Scout Team", roleId: "r_other" },
    ],
    members: [
      { id: "m_sarah", name: "Sarah", groupId: "g_pip", state: "active", devices: ["d_sarah_phone", "d_sarah_mac"] },
      { id: "m_alex", name: "Alex", groupId: "g_pip", state: "active", devices: ["d_alex_phone"] },
      { id: "m_other", name: "Outside", groupId: "g_scout", state: "active", devices: ["d_other_phone"] },
    ],
  };
  const devices = [
    { id: "d_owner_phone", name: "Owner iPhone", kind: "phone", platform: "ios" },
    { id: "d_gadget", name: "Sensor", kind: "gadget", platform: "linux" },
    { id: "d_sarah_phone", name: "Sarah iPhone", memberId: "m_sarah", kind: "phone", platform: "ios" },
    { id: "d_sarah_mac", name: "Sarah Mac", memberId: "m_sarah", kind: "desktop", platform: "darwin" },
    { id: "d_alex_phone", name: "Alex iPhone", memberId: "m_alex", kind: "phone", platform: "ios" },
    { id: "d_other_phone", name: "Outside iPhone", memberId: "m_other", kind: "phone", platform: "ios" },
  ];
  const pushByDevice = {
    d_owner_phone: { prefs: { routines: true } },
    d_sarah_phone: { prefs: { routines: true } },
    d_alex_phone: { prefs: { routines: false } },
  };
  ws.notifyTargetsOf = () => ({
    host: { name: "Studio Mac", platform: "darwin", headless: false, canNotify: true },
    team,
    devices,
    pushEnabled: (id) => pushByDevice[id]?.prefs?.routines === true,
    ownerName: "Owner",
  });

  // Owner sees owner + members with access to pip (not m_other, not gadgets).
  const ownerChat = ws.createChat("pip");
  const ownerTurn = activeTurn(ws, ownerChat, {});
  const ownerTools = toolMap(ws, "pip", ownerChat, ownerTurn.run, ownerTurn.task);
  assert.equal(ownerTools.routine_notify, undefined, "normal chat turns do not get routine_notify");
  const ownerTargets = JSON.parse(await ownerTools.routine_notify_targets.handler({}));
  assert.deepEqual(
    ownerTargets.people.map((p) => p.id),
    ["owner", "m_sarah", "m_alex"],
  );
  assert.equal(
    ownerTargets.people[0].devices.some((d) => d.id === "d_gadget"),
    false,
    "gadgets are excluded",
  );
  assert.equal(ownerTargets.people[0].devices.find((d) => d.id === "host").canNotify, true);
  assert.equal(ownerTargets.people[2].devices.find((d) => d.id === "d_alex_phone").canNotify, false);

  // Member caller sees eligible people by ID, plus ONLY their own devices (privacy).
  const memberChat = ws.createChat("pip", "m_sarah");
  const memberTurn = activeTurn(ws, memberChat, {});
  memberTurn.task.author = { memberId: "m_sarah" };
  const memberTools = toolMap(ws, "pip", memberChat, memberTurn.run, memberTurn.task);
  const memberTargets = JSON.parse(await memberTools.routine_notify_targets.handler({}));
  assert.deepEqual(
    memberTargets.people.map((p) => p.id),
    ["owner", "m_sarah", "m_alex"],
  );
  assert.equal(memberTargets.people.find((p) => p.id === "owner").devices, undefined, "member never sees owner devices or host");
  assert.equal(memberTargets.people.find((p) => p.id === "m_alex").devices, undefined, "member never sees other members' devices");
  assert.deepEqual(
    memberTargets.people.find((p) => p.id === "m_sarah").devices.map((d) => d.id),
    ["d_sarah_phone", "d_sarah_mac"],
  );

  // Owner creates a routine with notifyTargets (resolving by name + device id).
  const created = JSON.parse(
    await ownerTools.routine_create.handler({
      name: "Standup",
      instructions: "Send standup summary.",
      cadence: "daily",
      time: "09:00",
      timezone: NY,
      notifyTargets: { people: ["Sarah"], devices: ["host"] },
    }),
  );
  assert.deepEqual(created.notifyTargets, { people: ["m_sarah"], devices: ["host"] });
  assert.equal(created.notifySummary, "Sarah, Studio Mac");

  // Contradictory notify: false + notifyTargets is rejected.
  await assert.rejects(
    async () =>
      ownerTools.routine_update.handler({
        id: created.id,
        notify: false,
        notifyTargets: { people: ["owner"] },
      }),
    /not both/,
  );

  // Member cannot target another person's device or host when creating a routine.
  await assert.rejects(
    async () =>
      memberTools.routine_create.handler({
        name: "Sneaky",
        instructions: "Ping Alex's phone.",
        cadence: "daily",
        time: "10:00",
        timezone: NY,
        notifyTargets: { devices: ["d_alex_phone"] },
      }),
    /own devices|Unknown|ineligible/i,
  );
  await assert.rejects(
    async () =>
      memberTools.routine_create.handler({
        name: "Sneaky Host",
        instructions: "Ping host.",
        cadence: "daily",
        time: "10:00",
        timezone: NY,
        notifyTargets: { devices: ["host"] },
      }),
    /own devices|Unknown|ineligible/i,
  );

  // Duplicating a routine to another bot filters out targets ineligible for that bot.
  const copiedId = ws.panels.routines.duplicate(created.id, "scout");
  assert.deepEqual(
    ws.panels.routines.find(copiedId).entry.notifyTargets,
    { devices: ["host"] },
    "Sarah has no access to scout, so only host survives",
  );

  // Destination note tells the agent about routine_notify_targets & routine_notify when multiple targets exist.
  const note = ws.panels.routines.destinationNote(ws.chat(created.id), 1);
  assert.match(note, /routine_notify_targets/);
  assert.match(note, /routine_notify/);

  // Routine run: routine_notify supports only (with warnings & custom message), last-call-wins, none, and default.
  const runTurn = activeTurn(ws, created.id, { scheduleId: 1, trigger: "scheduled" });
  const runTools = toolMap(ws, "pip", created.id, runTurn.run, runTurn.task);

  const res1 = JSON.parse(
    await runTools.routine_notify.handler({
      mode: "only",
      people: ["m_alex"],
      message: "Deploy check needs Alex",
    }),
  );
  assert.equal(res1.ok, true);
  assert.equal(res1.mode, "only");
  assert.equal(res1.warnings.length, 1, "Alex's phone has routines disabled");
  assert.deepEqual(runTurn.run.notifyTargets, { mode: "only", people: ["m_alex"], message: "Deploy check needs Alex" });

  // Last-call-wins replaces the previous override.
  const res2 = JSON.parse(await runTools.routine_notify.handler({ mode: "none" }));
  assert.equal(res2.mode, "none");
  assert.deepEqual(res2.targets, { host: false, devices: [] });
  assert.deepEqual(runTurn.run.notifyTargets, { mode: "none" });

  // mode: "default" removes run.notifyTargets.
  const res3 = JSON.parse(await runTools.routine_notify.handler({ mode: "default" }));
  assert.equal(res3.mode, "default");
  assert.equal(runTurn.run.notifyTargets, undefined);

  // mode: "only" without targets is rejected; deliver.to === "none" hides routine_notify.
  await assert.rejects(async () => runTools.routine_notify.handler({ mode: "only" }), /at least one/);
  ws.active.delete(created.id);
  const silent = JSON.parse(
    await ownerTools.routine_create.handler({
      name: "Background",
      instructions: "Just run.",
      cadence: "daily",
      time: "08:00",
      timezone: NY,
      deliver: { to: "none" },
    }),
  );
  const silentTurn = activeTurn(ws, silent.id, { scheduleId: 1, trigger: "scheduled" });
  const silentTools = toolMap(ws, "pip", silent.id, silentTurn.run, silentTurn.task);
  assert.equal(silentTools.routine_notify, undefined, "no-output routines do not expose routine_notify");
  ws.active.delete(silent.id);
  ws.active.delete(ownerChat);
  ws.active.delete(memberChat);
});

test("quiet hours include the start, exclude the end and can cross midnight", () => {
  const at = (h, m = 0) => new Date(Date.UTC(2026, 10, 17, h, m));
  const night = { enabled: true, from: "22:00", to: "07:00" };
  assert.equal(inQuietHours(night, at(22), "UTC"), true);
  assert.equal(inQuietHours(night, at(23, 30), "UTC"), true);
  assert.equal(inQuietHours(night, at(6, 59), "UTC"), true);
  assert.equal(inQuietHours(night, at(7), "UTC"), false);
  assert.equal(inQuietHours(night, at(12), "UTC"), false);
  assert.equal(inQuietHours(night, at(3), NY), true, "03:00Z is 22:00 in New York");
  assert.equal(inQuietHours(night, at(13), NY), false, "13:00Z is 08:00 in New York");
  const day = { enabled: true, from: "09:00", to: "17:00" };
  assert.equal(inQuietHours(day, at(9), "UTC"), true);
  assert.equal(inQuietHours(day, at(17), "UTC"), false);
  assert.equal(inQuietHours(day, at(8, 59), "UTC"), false);
  assert.equal(inQuietHours({ enabled: true, from: "08:00", to: "08:00" }, at(8), "UTC"), false, "equal times make an empty window");
  assert.equal(inQuietHours({ ...night, enabled: false }, at(23), "UTC"), false);
});

test("notification decisions follow the toggles, focus, quiet hours and run kind", () => {
  const noon = new Date(Date.UTC(2026, 10, 17, 12));
  const settings = { notifications: structuredClone(defaultSettings.notifications) };
  const ctx = (extra = {}) => ({ settings, focused: false, now: noon, timeZone: "UTC", ...extra });
  const bot = { name: "Pip" };
  const chat = { id: "c1", title: "Plans", messages: [{ role: "user", text: "Hi", runId: "r1" }, { role: "assistant", text: "## Here you go\nSecond line", runId: "r1" }] };
  const reply = { type: "turn", bot, chat, run: { id: "r1", chatId: "c1", title: "Hi", status: "Completed" } };
  assert.deepEqual(decide(reply, ctx()), { title: "Pip · Plans", body: "Here you go", chatId: "c1" });
  assert.equal(decide(reply, ctx({ focused: true })), null, "no reply alert while the window is focused");
  assert.equal(decide({ ...reply, run: { ...reply.run, notify: false } }, ctx()), null, "a quiet shortcut turn suppresses its reply alert");
  assert.equal(decide({ ...reply, run: { ...reply.run, status: "Stopped" } }, ctx()), null);

  const routine = { ...reply, run: { ...reply.run, title: "Inbox", trigger: "scheduled", scheduleId: 1 } };
  assert.deepEqual(decide(routine, ctx({ focused: true })), { title: "Pip · Inbox", body: "Here you go", chatId: "c1" }, "routines notify even when focused");
  const failed = { ...routine, run: { ...routine.run, status: "Needs you", detail: "Copilot is offline\nstack" } };
  assert.equal(decide(failed, ctx()).body, "Failed: Copilot is offline");
  const runNow = { ...reply, run: { ...reply.run, title: "Inbox", trigger: "manual", scheduleId: 1 } };
  assert.ok(decide(runNow, ctx({ focused: true })), "Run now counts as a routine run");

  // Targeted routine host notifications: notifyTargets, run.notifyTargets, custom message, and failure fallback.
  const hostRoutine = {
    ...routine,
    chat: {
      ...chat,
      schedules: [{ id: 1, routine: true, notify: true, notifyTargets: { people: ["m_sarah"] } }],
    },
  };
  assert.equal(decide(hostRoutine, ctx()), null, "host skipped when routine targets only a team member");
  const hostIncluded = {
    ...routine,
    chat: {
      ...chat,
      schedules: [{ id: 1, routine: true, notify: true, notifyTargets: { devices: ["host"] } }],
    },
  };
  assert.deepEqual(decide(hostIncluded, ctx()), { title: "Pip · Inbox", body: "Here you go", chatId: "c1" });
  const quietRoutineWithOverride = {
    ...routine,
    chat: { ...chat, schedules: [{ id: 1, routine: true, notify: false }] },
    run: { ...routine.run, notifyTargets: { mode: "only", people: ["owner"], message: "Urgent: check deploy" } },
  };
  assert.deepEqual(
    decide(quietRoutineWithOverride, ctx()),
    { title: "Pip · Inbox", body: "Urgent: check deploy", chatId: "c1" },
    "run.notifyTargets mode:only overrides quiet routine and supplies custom message",
  );
  const suppressedRun = {
    ...hostIncluded,
    run: { ...routine.run, notifyTargets: { mode: "none" } },
  };
  assert.equal(decide(suppressedRun, ctx()), null, "run.notifyTargets mode:none silences host");
  const failedMemberOnly = {
    ...hostRoutine,
    run: { ...routine.run, status: "Needs you", detail: "Model crashed" },
  };
  assert.equal(decide(failedMemberOnly, ctx()), null, "member-only routine keeps host quiet even on failure");
  const failedHostTargeted = {
    ...hostIncluded,
    run: {
      ...routine.run,
      status: "Needs you",
      detail: "Model crashed",
      notifyTargets: { mode: "only", devices: ["host"], message: "Custom message should not hide failure" },
    },
  };
  assert.equal(
    decide(failedHostTargeted, ctx())?.body,
    "Failed: Model crashed",
    "failed targeted run alerts host with failure detail instead of custom message",
  );
  const failedSuppressed = {
    ...hostIncluded,
    run: { ...routine.run, status: "Needs you", detail: "Model crashed", notifyTargets: { mode: "none" } },
  };
  assert.equal(decide(failedSuppressed, ctx()), null, "explicit mode:none suppresses even failure alerts");

  const panel = { ...reply, run: { ...reply.run, panelId: "p", trigger: "scheduled" } };
  assert.equal(decide(panel, ctx()), null, "successful panel refreshes stay quiet");
  assert.ok(decide({ ...panel, run: { ...panel.run, status: "Needs you", detail: "x" } }, ctx()));

  const request = { type: "request", bot, request: { id: "q", chatId: "c1", botId: "pip", kind: "permission", title: "Run git status" } };
  assert.deepEqual(decide(request, ctx()), { title: "Pip needs your approval", body: "Run git status", chatId: "c1", requestId: "q" });
  assert.equal(decide(request, ctx({ focused: true })), null);
  assert.equal(decide({ ...request, request: { ...request.request, kind: "question" } }, ctx()).title, "Pip has a question");

  settings.notifications.replies = false;
  assert.equal(decide(reply, ctx()), null);
  settings.notifications.routines = false;
  assert.equal(decide(routine, ctx()), null);
  settings.notifications.requests = false;
  assert.equal(decide(request, ctx()), null);
  Object.assign(settings.notifications, { replies: true, routines: true, requests: true });
  settings.notifications.quietHours = { enabled: true, from: "11:00", to: "13:00" };
  for (const e of [reply, routine, request]) assert.equal(decide(e, ctx()), null, "quiet hours skip every alert");
  assert.equal(firstLine("\n\n- **x**" + "y".repeat(200)).length, 140);
});

test("notification settings are validated and merged", () => {
  const s = changeSettings(defaultSettings, { notifications: { replies: false, quietHours: { enabled: true, from: "23:30" } } });
  assert.deepEqual(s.notifications, {
    replies: false,
    routines: true,
    requests: true,
    reminders: true,
    goalLetters: false,
    quietHours: { enabled: true, from: "23:30", to: "07:00" },
    bots: { mode: "all", ids: [] },
    mutedBots: [],
  });
  assert.equal(changeSettings(s, { notifications: { reminders: false } }).notifications.reminders, false);
  assert.equal(changeSettings(s, { notifications: { goalLetters: true } }).notifications.goalLetters, true);
  const filtered = changeSettings(s, { notifications: { bots: { mode: "only", ids: ["pip", "pip"] }, mutedBots: ["scout"] } });
  assert.deepEqual(filtered.notifications.bots, { mode: "only", ids: ["pip"] });
  assert.deepEqual(filtered.notifications.mutedBots, ["scout"]);
  assert.throws(() => changeSettings(s, { notifications: { reminders: "yes" } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { goalLetters: "yes" } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { quietHours: { from: "24:00" } } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { replies: "yes" } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { sound: true } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { bots: { mode: "bogus", ids: [] } } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { bots: { mode: "only", ids: [123] } } }), /Invalid notification/);
  assert.throws(() => changeSettings(s, { notifications: { mutedBots: "pip" } }), /Invalid notification/);
});

test("usage totals by day, model and bot over 7, 30 and 90 days", () => {
  const now = Date.UTC(2026, 10, 17, 18);
  const day = 86400000;
  const state = {
    bots: [{ id: "pip", name: "Pip" }, { id: "scout", name: "Scout" }],
    chats: [{ id: "a", botId: "pip", title: "=SUM(1)" }, { id: "b", botId: "scout", title: "Research, notes" }],
    runs: [
      { id: "1", chatId: "a", time: now - 1000, status: "Completed", title: "One", usage: { input: 100, output: 50, cost: 0.5, model: "gpt-x" } },
      { id: "2", chatId: "a", time: now - day, status: "Completed", title: "Two", model: { model: "claude-y" }, usage: { input: 10, output: 5 } },
      { id: "3", chatId: "b", time: now - 10 * day, status: "Needs you", title: "Three", usage: { input: 1000, output: 1, model: "gpt-x", cost: 1 } },
      { id: "4", chatId: "b", time: now - 40 * day, status: "Completed", title: "Old", usage: { input: 7, output: 7 } },
      { id: "5", chatId: "a", time: now - 2000, status: "Working", title: "Live" },
      { id: "6", chatId: "gone", time: now - 3000, status: "Completed", title: "No usage" },
    ],
  };
  // Two providers can have a model of the same id: each gets its own row, named with its provider.
  const twice = usageReport(
    {
      ...state,
      runs: [
        { id: "a", chatId: "a", time: now - 1000, status: "Completed", title: "A", model: { model: "gpt-x", provider: "copilot" }, usage: { input: 5, output: 1 } },
        { id: "b", chatId: "a", time: now - 900, status: "Completed", title: "B", model: { model: "gpt-x", provider: "codex" }, usage: { input: 9, output: 1 } },
        { id: "c", chatId: "a", time: now - 800, status: "Completed", title: "C", model: { model: "gpt-x", provider: "codex" }, usage: { input: 9, output: 1 } },
      ],
    },
    { days: 7, now, timeZone: "UTC" },
  );
  assert.deepEqual(twice.byModel.map((m) => [m.provider, m.model, m.turns]), [["codex", "gpt-x", 2], ["copilot", "gpt-x", 1]]);
  const week = usageReport(state, { days: 7, now, timeZone: "UTC" });
  assert.equal(week.byDay.length, 7);
  assert.equal(week.byDay.at(-1).date, "2026-11-17");
  assert.deepEqual(
    { turns: week.totals.turns, input: week.totals.input, output: week.totals.output, cost: week.totals.cost, priced: week.totals.priced },
    { turns: 3, input: 110, output: 55, cost: 0.5, priced: 1 },
  );
  assert.equal(week.byDay.at(-1).turns, 2);
  assert.equal(week.byDay.at(-2).input, 10);
  assert.deepEqual(week.byModel.map((m) => [m.model, m.turns]), [["gpt-x", 1], ["claude-y", 1], ["Unknown", 1]]);
  assert.deepEqual(week.byBot.map((b) => [b.name, b.turns]), [["Pip", 2], ["Deleted bot", 1]]);
  const month = usageReport(state, { days: 30, now, timeZone: "UTC" });
  assert.equal(month.totals.turns, 4);
  assert.equal(month.byModel[0].model, "gpt-x");
  assert.equal(month.byModel[0].input, 1100);
  assert.equal(usageReport(state, { days: 90, now, timeZone: "UTC" }).totals.turns, 5);
  assert.throws(() => usageReport(state, { days: 12, now }), /7, 30 or 90/);
  // A run at 02:00Z on the 17th is the 16th in New York.
  const ny = usageReport({ ...state, runs: [{ ...state.runs[0], time: Date.UTC(2026, 10, 17, 2) }] }, { days: 7, now, timeZone: NY });
  assert.equal(ny.byDay.find((d) => d.turns).date, "2026-11-16");
  const csv = usageCsv(state, { days: 7, now, timeZone: "UTC" }).trim().split("\n");
  assert.equal(csv.length, 4);
  // Columns added later go at the end, so a sheet made from an older export still lines up.
  assert.match(csv[0], /^time,date,bot,chat,title,status,trigger,model,input_tokens.*,duration_ms,provider,cache_write_tokens,harness,billing,api_cost,speed,decision_kind,estimated_saved_tokens,estimated_saved_usd$/);
  assert.ok(csv.some((l) => l.includes(`"'=SUM(1)"`)), "formula-like cells are neutralized");
});

test("self-destructing one-time routines validate, deliver to the target chat, and delete themselves", async (t) => {
  const { ws } = setup(t);
  const r = ws.panels.routines;
  r.selfDestructDelayMs = 20;

  // Rejects deleteAfterRun on recurring cadences or non-booleans.
  assert.throws(
    () =>
      r.create(
        { botId: "pip", name: "Daily", prompt: "Hi", cadence: { kind: "daily", time: "09:00" }, timezone: NY, deleteAfterRun: true },
        T0,
      ),
    /one-time/,
  );
  assert.throws(
    () =>
      r.create(
        { botId: "pip", name: "Bad", prompt: "Hi", cadence: { kind: "once", date: "2026-11-18", time: "09:00" }, timezone: NY, deleteAfterRun: "yes" },
        T0,
      ),
    /true or false/,
  );

  // Switching away from a one-time cadence clears deleteAfterRun.
  const editId = r.create(
    {
      botId: "pip",
      name: "One-off",
      prompt: "Remind me",
      cadence: { kind: "once", date: "2026-11-18", time: "09:00" },
      timezone: NY,
      deliver: { to: "chat" },
      deleteAfterRun: true,
    },
    T0,
  );
  assert.equal(ws.chat(editId).schedules[0].deleteAfterRun, true);
  const copyId = r.duplicate(editId, "pip", T0);
  assert.equal(ws.chat(copyId).schedules[0].deleteAfterRun, true);
  r.update(editId, { cadence: { kind: "daily", time: "09:00" }, timezone: NY }, T0);
  assert.equal(ws.chat(editId).schedules[0].deleteAfterRun, undefined);

  // Target 1:1 chat for reminder delivery.
  const targetChatId = ws.createChat("pip", "Deploy checklist");
  const remindId = r.create(
    {
      botId: "pip",
      name: "Remind: Ship build",
      prompt: "Remind the person about shipping.",
      cadence: { kind: "once", date: "2026-11-18", time: "09:00" },
      timezone: NY,
      deliver: { to: "chat", chatId: targetChatId },
      notify: true,
      deleteAfterRun: true,
    },
    T0,
  );

  // A manual run before the scheduled time does not delete the routine.
  await r.run(remindId);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(ws.chat(remindId), "manual run before schedule preserves the routine");
  assert.equal(ws.chat(remindId).schedules[0].deleteAfterRunAt, undefined);

  // When the scheduled time arrives, it delivers to targetChatId and then removes itself.
  const fireAt = ws.chat(remindId).schedules[0].nextAt;
  tickChatSchedules(ws, fireAt);
  await ws.active.get(remindId).done;

  // Delivered into the target chat immediately.
  const target = ws.chat(targetChatId);
  assert.ok(target.messages.some((m) => m.role === "assistant" && m.text.includes("Done:")));
  // Self-destruct timestamp recorded, then removed after the grace window.
  assert.ok(typeof ws.chat(remindId).schedules[0].deleteAfterRunAt === "number");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.throws(() => ws.chat(remindId), /Unknown chat/, "routine chat deleted after grace window");
  assert.ok(ws.chat(targetChatId), "target chat remains intact");
});

test("tickChatSchedules sweeps expired self-destructing routines after a restart", async (t) => {
  const { ws } = setup(t);
  const r = ws.panels.routines;
  const id = r.create(
    {
      botId: "pip",
      name: "Remind: Restart cleanup",
      prompt: "Remind me",
      cadence: { kind: "once", date: "2026-11-18", time: "09:00" },
      timezone: NY,
      deliver: { to: "chat" },
      deleteAfterRun: true,
    },
    T0,
  );
  const entry = ws.chat(id).schedules[0];
  entry.nextAt = null;
  entry.finishedAt = T0 + 1000;
  entry.deleteAfterRunAt = T0 + 6000;

  // Before deleteAfterRunAt: still present.
  tickChatSchedules(ws, T0 + 5000);
  assert.ok(ws.chat(id));

  // At or after deleteAfterRunAt: swept automatically.
  tickChatSchedules(ws, T0 + 6000);
  assert.throws(() => ws.chat(id), /Unknown chat/);
});

test("routine limits allow every-minute crons and up to 500 routines per bot", async (t) => {
  assert.equal(MAX_ROUTINES_PER_BOT, 500);
  assert.equal(MIN_ROUTINE_INTERVAL_MS, 60_000);
  assert.equal(FAST_SCHEDULE_WARN_MS, 15 * 60_000);

  // slowEnough defaults to the 1-minute floor, while honoring explicit thresholds.
  assert.equal(slowEnough("* * * * *"), true);
  assert.equal(slowEnough("*/5 * * * *"), true);
  assert.equal(slowEnough("*/15 * * * *"), true);
  assert.equal(slowEnough("* * * * * *"), false);
  assert.equal(slowEnough("* * * * *", FAST_SCHEDULE_WARN_MS), false);
  assert.equal(slowEnough("*/15 * * * *", FAST_SCHEDULE_WARN_MS), true);

  const { ws } = setup(t);
  const r = ws.panels.routines;
  const pipChat = ws.createChat("pip");
  const turn = activeTurn(ws, pipChat, {});
  const pip = toolMap(ws, "pip", pipChat, turn.run, turn.task);

  // Bot can create and update a routine to run every minute via routine_create / routine_update.
  const minute = JSON.parse(
    await pip.routine_create.handler({
      name: "Every minute",
      instructions: "Check queue.",
      cadence: "custom",
      cron: "* * * * *",
      timezone: "UTC",
    }),
  );
  assert.equal(minute.cadence, "Custom · * * * * *");
  const updated = JSON.parse(
    await pip.routine_update.handler({
      id: minute.id,
      cadence: "custom",
      cron: "*/2 * * * *",
      timezone: "UTC",
    }),
  );
  assert.equal(updated.cadence, "Custom · */2 * * * *");

  // Seed 499 more routines on pip (total 500) without triggering 500 disk writes.
  for (let i = 1; i < MAX_ROUTINES_PER_BOT; i++) {
    ws.state.chats.push({
      id: "r-" + i,
      botId: "pip",
      title: "Routine · R" + i,
      messages: [],
      schedules: [{ id: 1, routine: true, enabled: true, name: "R" + i, prompt: "Hi", cadence: { kind: "daily", time: "09:00" }, cron: "0 9 * * *", timezone: "UTC", recurring: true, nextAt: T0 + 60_000 }],
    });
  }
  assert.equal(r.list("pip").length, 500);

  // The 501st routine is rejected both via the bot tool and via Routines.create().
  await assert.rejects(
    async () =>
      pip.routine_create.handler({
        name: "One too many",
        instructions: "Nope.",
        cadence: "daily",
        time: "09:00",
        timezone: "UTC",
      }),
    /already have 500 routines/,
  );
  assert.throws(
    () => r.create({ botId: "pip", name: "One too many", prompt: "Nope.", cadence: { kind: "daily", time: "09:00" }, timezone: "UTC" }, T0),
    /already has 500 routines/,
  );

  // Another bot still has its own 500-routine quota.
  const otherId = r.create({ botId: "scout", name: "Scout routine", prompt: "Hi", cadence: { kind: "custom", cron: "* * * * *" }, timezone: "UTC" }, T0);
  assert.ok(ws.chat(otherId));
  ws.active.delete(pipChat);
});

test("routines run with full profile and memory by default and omit them when lightContext is enabled", async (t) => {
  const { ws, options } = setup(t);
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const profileDir = join(ws.dir, "files", "pip");
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(join(profileDir, "AGENTS.md"), "Working rule: always cite sources.");
  writeFileSync(join(profileDir, "USER.md"), "User prefers short bullet replies.");
  writeFileSync(join(profileDir, "IDENTITY.md"), "Voice: calm and direct.");
  ws.memory.save("pip", "Never wake the user on weekends.");
  const r = ws.panels.routines;

  const fullId = r.create(
    { botId: "pip", name: "Full routine", prompt: "Check status", cadence: { kind: "daily", time: "09:00" }, timezone: NY },
    T0,
  );
  assert.equal(ws.chat(fullId).schedules[0].lightContext, undefined);
  await r.run(fullId);
  const fullSystem = options.at(-1)?.systemMessage?.content ?? "";
  assert.match(fullSystem, /Working rule: always cite sources\./);
  assert.match(fullSystem, /User prefers short bullet replies\./);
  assert.match(fullSystem, /Voice: calm and direct\./);
  assert.match(fullSystem, /Never wake the user on weekends\./);

  const lightId = r.create(
    { botId: "pip", name: "Light routine", prompt: "Check status", cadence: { kind: "daily", time: "09:00" }, timezone: NY, lightContext: true },
    T0,
  );
  assert.equal(ws.chat(lightId).schedules[0].lightContext, true);
  assert.equal(r.view(ws.chat(lightId), ws.chat(lightId).schedules[0]).lightContext, true);
  const copyId = r.duplicate(lightId, "pip", T0);
  assert.equal(ws.chat(copyId).schedules[0].lightContext, true);
  await r.run(lightId);
  const lightSystem = options.at(-1)?.systemMessage?.content ?? "";
  assert.doesNotMatch(lightSystem, /Working rule: always cite sources\./);
  assert.doesNotMatch(lightSystem, /User prefers short bullet replies\./);
  assert.doesNotMatch(lightSystem, /Voice: calm and direct\./);
  assert.doesNotMatch(lightSystem, /Never wake the user on weekends\./);

  // Toggling lightContext off restores full context on the next run.
  r.update(lightId, { lightContext: false }, T0);
  assert.equal(ws.chat(lightId).schedules[0].lightContext, undefined);
  await r.run(lightId);
  const restoredSystem = options.at(-1)?.systemMessage?.content ?? "";
  assert.match(restoredSystem, /Working rule: always cite sources\./);
  assert.match(restoredSystem, /Never wake the user on weekends\./);
});
