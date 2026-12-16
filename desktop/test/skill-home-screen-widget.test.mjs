import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { skillSupport } from '../desktop/providers/skills.mjs';

const name = 'home-screen-widget';

async function loadSkill(t) {
  const ws = new Workspace(join(tempDir(t), 'data'), fakeClient().client, () => {});
  const bot = ws.bot('pip');
  const support = skillSupport({ skills: ws.integrations.skillsFor(bot) });
  assert.ok(support.list.some(s => s.name === name));
  const read = support.tools.find(tool => tool.name === 'skill_read');
  const skill = JSON.parse(await read.handler({ name: `/${name}` }));
  assert.equal(skill.name, name);
  const examples = [...skill.instructions.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]));
  return { ws, bot, examples };
}

test('the bundled skill covers all native kinds in one turn and respects the bot switch', async t => {
  const { ws, bot, examples } = await loadSkill(t);
  const off = skillSupport({ skills: ws.integrations.skillsFor({ ...bot, skillsOff: [name] }) });
  assert.ok(!off.list.some(s => s.name === name));
  assert.ok(examples.length <= 8, 'the host accepts at most eight cards per turn');
  assert.deepEqual(new Set(examples.map(e => e.kind)), new Set(['forecast', 'agenda', 'progress', 'metric', 'list', 'score', 'groceries']));
});

test('forecast, agenda and goal use native data without decorative substitutes', async t => {
  const { examples } = await loadSkill(t);
  const [weather, calendar, goal] = ['forecast', 'agenda', 'progress'].map(kind => {
    const example = examples.find(e => e.kind === kind && !e.art && !e.style && !e.icon);
    assert.ok(example, `missing adaptive ${kind} example`);
    return example;
  });
  assert.ok(['°C', '°F'].includes(weather.unit));
  assert.ok(weather.items.length >= 3 && weather.items.length <= 10);
  assert.ok(Number.isFinite(weather.items[0].value));
  assert.ok(weather.items.every(day => day.condition && day.low <= day.high));
  assert.ok(weather.items.slice(1).every(day => day.value == null), 'only today has an observation');
  assert.ok(calendar.items.length >= 2);
  assert.ok(calendar.items.every((event, i) => event.at < event.until && (!i || calendar.items[i - 1].at <= event.at)));
  assert.ok(goal.goal > 0 && goal.items[0].value > 0 && goal.items[0].value < goal.goal);
  assert.ok(['bar', 'marks'].includes(goal.shape));
  assert.ok(goal.unit && goal.items.length > 2);
  const [, ...history] = examples.find(e => e.kind === 'metric').items;
  assert.ok(history.some(p => p.value < 0) && history.some(p => p.value > 0), 'chart crosses zero');
});

test('render_widget preserves the examples as unsaved drafts, including the size-specific scenes', async t => {
  const { ws, bot, examples } = await loadSkill(t);
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: 'preview', botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(bot, chat, run, task).find(tool => tool.name === 'render_widget');
  assert.ok(examples.some(e => e.art?.small && e.art.medium && e.art.large && e.art.extraLarge && e.art.tall));
  for (const example of examples) {
    await t.test(`${example.kind}: ${example.title}`, async () => {
      const before = run.cards?.length ?? 0;
      const receipt = JSON.parse(await render.handler(example));
      assert.equal(receipt.displayed, example.title);
      assert.equal(receipt.saved, false);
      assert.equal(run.cards.length, before + 1);
      const { widget } = run.cards.at(-1);
      assert.equal(widget.revision, 0);
      assert.equal(widget.everyMinutes, 0);
      for (const key of ['kind', 'size', 'unit', 'goal', 'shape']) {
        if (key in example) assert.deepEqual(widget[key], example[key], key);
      }
      // A forecast can resolve an omitted temperature to the high at storage or display time.
      const readings = items => items.map(day => ({ ...day, value: day.value ?? day.high }));
      if (example.kind === 'forecast') assert.deepEqual(readings(widget.items), readings(example.items));
      else assert.deepEqual(widget.items, example.items);
      for (const [size, box] of Object.entries({ small: [160, 160], medium: [340, 160], large: [340, 340], extraLarge: [700, 340], tall: [340, 700] })) {
        if (!example.art?.[size]) continue;
        const scene = widget.art[size];
        assert.deepEqual(scene.box, box);
        assert.equal(scene.fit, 'contain');
        assert.ok(scene.layers.length > 0);
      }
    });
  }
  assert.equal(ws.snapshot().homeWidgets.length, 0);
});
