import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { skillSupport } from '../desktop/providers/skills.mjs';

const name = 'home-screen-widget';
const json = text => [...text.matchAll(/```json\r?\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]));
const families = { small: [160, 160], medium: [340, 160], large: [340, 340], extraLarge: [700, 340], tall: [340, 700] };

async function loadSkill(t) {
  const ws = new Workspace(join(tempDir(t), 'data'), fakeClient().client, () => {});
  const bot = ws.bot('pip');
  const support = skillSupport({ skills: ws.integrations.skillsFor(bot) });
  assert.ok(support.list.some(s => s.name === name));
  const read = support.tools.find(tool => tool.name === 'skill_read');
  const skill = JSON.parse(await read.handler({ name: `/${name}` }));
  assert.equal(skill.name, name);
  // The shortcuts are a secondary reference that ships beside the skill, not in it.
  assert.ok(skill.files.includes(join('reference', 'shortcuts.md')));
  const legacy = json(readFileSync(join(skill.folder, 'reference', 'shortcuts.md'), 'utf8'));
  return { ws, bot, designs: json(skill.instructions), legacy };
}

function privateTurn(t, ws, bot) {
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: 'preview', botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  return { run, render: ws.panels.tools(bot, chat, run, task).find(tool => tool.name === 'render_widget') };
}

test('the bundled skill teaches one designed layout and keeps every shortcut kind in its reference', async t => {
  const { ws, bot, designs, legacy } = await loadSkill(t);
  const off = skillSupport({ skills: ws.integrations.skillsFor({ ...bot, skillsOff: [name] }) });
  assert.ok(!off.list.some(s => s.name === name));
  assert.equal(designs.length, 1, 'the main skill carries a single original design, not templates');
  const [design] = designs;
  assert.deepEqual(Object.keys(design.layout).sort(), Object.keys(families).sort());
  for (const key of ['kind', 'items', 'style', 'art', 'icon']) assert.ok(!(key in design), key);
  assert.ok(legacy.length <= 8, 'the host accepts at most eight cards per turn');
  assert.deepEqual(new Set(legacy.map(e => e.kind)), new Set(['forecast', 'agenda', 'progress', 'metric', 'list', 'score', 'groceries']));
});

test('the design example passes the live review, shows every family and presents with only its reviewId', async t => {
  const { ws, bot, designs: [design] } = await loadSkill(t);
  const { run, render } = privateTurn(t, ws, bot);
  const result = await render.handler(structuredClone(design));
  const review = JSON.parse(result.content[0].text);
  assert.deepEqual(review.appearances, ['light', 'dark', 'tinted']);
  assert.deepEqual(review.families, Object.keys(families));
  const images = result.content.slice(1);
  assert.equal(images.length, review.appearances.length);
  for (const part of images) {
    assert.equal(part.type, 'image');
    assert.equal(Buffer.from(part.data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.equal(run.cards, undefined, 'nothing is displayed before the review is accepted');
  assert.deepEqual(JSON.parse(await render.handler({ reviewId: review.reviewId })), { displayed: design.title, saved: false });
  const { widget } = run.cards.at(-1);
  assert.equal(widget.revision, 0);
  assert.equal(widget.everyMinutes, 0);
  assert.deepEqual(widget.layout, design.layout);
  assert.deepEqual(widget.data, design.data);
  for (const [family, [width, height]] of Object.entries(families)) {
    const face = widget.drawing.faces[family];
    assert.deepEqual([face.width, face.height], [width, height]);
    const words = face.layers.filter(l => l.type === 'text').map(l => l.text);
    assert.ok(words.some(w => w.includes(`${design.data.rise}%`)), `${family} shows the bound reading`);
    assert.ok(face.layers.some(l => l.accent), `${family} marks its motif for the system tint`);
  }
  // Repeats expand from data, so the tall column lists every check in order.
  const tall = widget.drawing.faces.tall.layers.filter(l => l.type === 'text').map(l => l.text);
  const times = design.data.checks.map(c => c.at);
  assert.deepEqual(tall.filter(w => times.includes(w)), times);
  assert.ok(widget.items.length > 0 && widget.items.every(i => typeof i.label === 'string'), 'older clients get a readable list');
  assert.equal(ws.snapshot().homeWidgets.length, 0);
});

test('render_widget preserves the shortcut examples as unsaved drafts, including the size-specific scenes', async t => {
  const { ws, bot, legacy } = await loadSkill(t);
  const { run, render } = privateTurn(t, ws, bot);
  assert.ok(legacy.some(e => e.art?.small && e.art.medium && e.art.large && e.art.extraLarge && e.art.tall));
  const [weather, calendar, goal] = ['forecast', 'agenda', 'progress'].map(kind => {
    const example = legacy.find(e => e.kind === kind && !e.art && !e.style && !e.icon);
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
  const [, ...history] = legacy.find(e => e.kind === 'metric').items;
  assert.ok(history.some(p => p.value < 0) && history.some(p => p.value > 0), 'chart crosses zero');
  for (const example of legacy) {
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
      for (const [size, box] of Object.entries(families)) {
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
