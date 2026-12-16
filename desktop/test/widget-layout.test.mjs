import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { Workspace } from './starter.mjs';
import { normalizeArt } from '../desktop/widget-art.mjs';
import * as preview from '../src/shared/widgetPreview.ts';
import { widgetFace } from '../src/shared/widgetFace.ts';
import { artLayout } from '../src/shared/widgetArt.ts';

const now = 1800000000000;
const days = ['Today', 'Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue'].map((label, i) => ({
  label, high: 8 + i, low: -3 + i, condition: i === 1 ? 'snow' : 'cloud', ...(i ? {} : { value: 0 }),
}));
const forecast = { title: 'Weather', kind: 'forecast', unit: '°C', items: days };
const reading = { title: 'Reading', kind: 'progress', goal: 24, unit: 'books', shape: 'marks', items: [{ label: 'Read', value: 18 }] };

function example(t) {
  const ws = new Workspace(join(tempDir(t), 'data'), fakeClient().client, () => {});
  const chat = ws.chat(ws.createChat('pip'));
  const run = { id: 'specimen', botId: 'pip', chatId: chat.id, time: now, steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const tool = ws.panels.tools(ws.bot('pip'), chat, run, task).find(t => t.name === 'render_widget');
  return { ws, chat, run, tool, draft(args) { tool.handler(args); return run.cards.at(-1).widget; } };
}

const sample = (w, size, dark = false) => preview.widgetSample(w, { ...preview.widgetOptions(w), size }, now, dark);

test('the same checked picture is available to the phone and desktop, with a different composition per size', t => {
  const { draft } = example(t);
  const faces = w => preview.widgetSizes.map(({ value }) => widgetFace(w, { ...preview.widgetOptions(w), size: value }, false, now));
  const [small, medium, large] = faces(draft(forecast));
  assert.doesNotMatch(small.svg, />Thu</);
  assert.match(medium.svg, />Thu</);
  assert.doesNotMatch(medium.svg, />Mon</);
  assert.match(large.svg, />Mon</);
  assert.match(large.description, /Snow/);
  const goal = draft({ ...reading, items: [...reading.items, { label: 'Mon', value: 12 }, { label: 'Tue', value: 18 }] });
  assert.match(faces(goal)[1].svg, /75%/);
  assert.match(faces(goal)[2].svg, /<polyline/);
  assert.doesNotMatch(faces(goal)[0].svg, /<polyline/);
  const input = { ...goal, title: 'R&D]]>Q', items: [{ label: 'x', value: 3, detail: 'hidden' }], showNotes: false };
  for (const f of faces(input)) {
    assert.ok(f.svg.includes('<![CDATA[R&D]]]]><![CDATA[>Q]]>'));
    assert.doesNotMatch(f.svg, /hidden|NaN|Infinity/);
    assert.doesNotMatch(f.description, /hidden/);
  }
});

test('render_widget previews all three layouts, with a flat default and checked weather data', t => {
  const { draft, ws, tool, chat, run } = example(t);
  assert.ok(tool.parameters.properties.kind.enum.includes('forecast'));
  assert.ok(tool.parameters.properties.art.properties.small);
  for (const changes of [{ unit: 'K' }, { items: [] }, { items: [days[0], days[0]] }, { items: Array(11).fill(days[0]) },
    ...[{ low: 9 }, { high: NaN }, { condition: 'unsupported' }, { value: Infinity }].map(row => ({ items: [{ ...days[0], ...row }] }))]) {
    assert.throws(() => draft({ ...forecast, ...changes }), /forecast|condition|temperature|degrees/i);
  }
  const widget = draft(forecast);
  assert.equal(preview.widgetSettings(widget, preview.widgetOptions(widget)).notes, false);
  assert.equal(widget.style, 'ink');
  assert.equal(widget.adaptive, true);
  assert.equal(sample(widget, 'small').rows[0].value, '0');
  assert.equal(sample(widget, 'small').unit, '°C');
  assert.notEqual(sample(widget, 'small').palette.bg, sample(widget, 'small', true).palette.bg);
  assert.deepEqual(['small', 'medium', 'large'].map(size => sample(widget, size).rows.length), [1, 4, 6]);
  assert.equal(sample(widget, 'medium').rows[1].weather, 'Snow');
  assert.equal(sample(widget, 'large').rows[0].low, '-3');
  assert.match(run.cards[0].blocks[0].items[0], /°C/);
  assert.equal(ws.snapshot().homeWidgets.length, 0);
  ws.panels.widgets.save(chat.id, widget.id, preview.widgetOptions(widget), 'owner');
  assert.deepEqual(ws.snapshot().homeWidgets[0].items[0], days[0]);
});

test('goals survive save, bound the drawing, keep the real number and never invent missing measurements', t => {
  const { draft, ws, chat } = example(t);
  for (const changes of [{ goal: 0 }, { goal: Infinity }, { shape: 'pie' }, { unit: 'way too many characters' },
    { items: [] }, { items: [{ label: 'Read', value: -1 }] }]) assert.throws(() => draft({ ...reading, ...changes }));
  const goal = draft(reading);
  const { progress } = sample(goal, 'medium');
  assert.deepEqual([progress.count, progress.done, progress.share, progress.percent, progress.remaining], [24, 18, .75, '75%', '6']);
  assert.equal(sample({ ...goal, items: [] }, 'large').progress, undefined);
  for (const value of [0, 24, 36]) {
    const s = sample({ ...goal, items: [{ label: 'Read', value }] }, 'large');
    assert.equal(s.rows[0].value, String(value));
    assert.equal(s.progress.share, Math.min(1, value / goal.goal));
    assert.equal(s.progress.reached, value >= 24);
  }
  assert.equal(sample({ ...goal, goal: 5000 }, 'medium').progress.count, 40);
  assert.equal(sample({ ...goal, goal: 5000 }, 'medium').progress.done, 0);
  assert.equal(sample({ ...goal, goal: 18.01 }, 'medium').progress.reached, false);
  assert.equal(sample({ ...goal, goal: 18.01 }, 'medium').progress.percent, '99%');
  const options = preview.widgetOptions(goal);
  assert.ok(!('goal' in options || 'unit' in options || 'shape' in options));
  ws.panels.widgets.save(chat.id, goal.id, options, 'owner');
  assert.equal(ws.snapshot().homeWidgets[0].goal, 24);
});

test('a trend has a signed scale, a centered constant series and a real endpoint even with one sample', () => {
  const metric = { ...reading, kind: 'metric', style: 'ink', items: [10, -4, 0, 4].map(value => ({ value, label: 'n' })) };
  assert.deepEqual(sample(metric, 'small').trend, []);
  assert.deepEqual(sample(metric, 'large').trend, [-4, 0, 4]);
  assert.deepEqual(preview.chartPoints([], 80, 40), []);
  assert.deepEqual(preview.chartPoints([-4, 0, 4], 80, 40), [{x:5,y:35},{x:40,y:20},{x:75,y:5}]);
  assert.deepEqual(preview.chartPoints([3], 80, 40), [{ x: 40, y: 20 }]);
  assert.deepEqual(preview.chartPoints([2, 2], 4, 4), [{ x: 2, y: 2 }, { x: 2, y: 2 }]);
});

test('an agenda fills available slots with fresh events, never shows hidden detail or a stale link', () => {
  const w = { style: 'ink', kind: 'agenda', title: 'Meetings', updatedAt: now, revision: 1, showNotes: false, showJoin: true,
    items: days.map(({ label }, i) => ({ label, at: now + i * 3600000, until: now + i * 3600000 + 1800000,
      url: 'https://example.org', detail: 'private' })) };
  assert.deepEqual(['small', 'medium', 'large'].map(size => sample(w, size).rows.length), [1, 3, 5]);
  assert.equal(sample(w, 'medium').rows[0].duration, '30 min');
  assert.equal(sample(w, 'large').rows[0].detail, undefined);
  assert.equal(sample({ ...w, stale: true }, 'medium').join, false);
  for (const { value: size } of preview.widgetSizes) {
    const options = { ...preview.widgetOptions(w), size };
    const face = widgetFace({ ...w, stale: true }, options, false, now);
    assert.doesNotMatch(face.svg + face.description, /private|Join|example.org/);
    assert.match(face.description, /Out of date/);
  }
});

const scene = (x, side = 'right') => ({ reserve: { side, fraction: .3 }, layers: [{ type: 'circle', cx: x, cy: 70, r: 12, fill: '#018080' }] });
test('tablet editors and artwork select independent dimensions without sending unknown indices to old clients', t => {
  const { draft, tool, ws, chat } = example(t);
  assert.deepEqual(tool.parameters.properties.size.enum, preview.widgetSizes.map(s => s.value));
  const w = draft({ ...forecast, size: 'tall', art: { tall: scene(112), extraLarge: scene(623) } });
  assert.equal(w.size, 'large');
  assert.equal(preview.widgetOptions(w).size, 'tall');
  assert.deepEqual(w.art.tall.box, [340, 700]);
  assert.deepEqual(w.art.extraLarge.box, [700, 340]);
  assert.match(sample(w, 'tall').art.svg, /cx="112"/);
  assert.match(sample(w, 'extraLarge').art.svg, /cx="623"/);
  assert.equal(sample(w, 'large').art, undefined);
  assert.equal(sample(w, 'tall').rows.length, 7);
  assert.match(widgetFace(w, { ...preview.widgetOptions(w), size: 'extraLarge' }, false).svg, /viewBox="0 0 740 360"/);
  ws.panels.widgets.save(chat.id, w.id, { ...preview.widgetOptions(w), size: 'extraLarge' }, 'owner');
  const [saved] = ws.snapshot().homeWidgets;
  assert.equal(saved.tabletSize, 'extraLarge');
  ws.panels.widgets.save(chat.id, w.id, { ...preview.widgetOptions(saved), size: 'small' }, 'owner');
  assert.equal(ws.snapshot().homeWidgets[0].tabletSize, undefined);
  assert.throws(() => draft({ ...forecast, size: 'desktop' }), /settings/);
});
test('a vertical reservation also protects square artwork on a wide widget', () => {
  const art = normalizeArt({ ...scene(80, 'bottom'), box: [160,160], fit: 'cover' }, 'metric');
  assert.deepEqual(artLayout(art, 340, 160), { x: 90, y: 0, scale: 1 });
});

test('size scenes normalize independently; nesting and aggregate resource overruns fail', () => {
  const art = normalizeArt({ ...scene(270), small: scene(24, 'left'), medium: scene(285), large: scene(300) }, 'forecast');
  assert.deepEqual(art.small.box, [160, 160]);
  assert.deepEqual(art.medium.box, [340, 160]);
  assert.deepEqual(art.large.box, [340, 340]);
  assert.equal(art.small.fit, 'contain');
  const w = { ...forecast, art, style: 'ink' };
  assert.match(sample(w, 'small').art.svg, /cx="24"/);
  assert.equal(sample(w, 'small').art.reserve.left, 51);
  assert.match(sample(w, 'large').art.svg, /cx="300"/);
  assert.match(sample({ ...w, art: { ...art, medium: undefined } }, 'medium').art.svg, /cx="270"/);
  assert.throws(() => normalizeArt({ small: { medium: scene(1) } }, 'metric'), /Widget art/);
  assert.throws(() => normalizeArt({ large: { layers: [{ type: 'unknown' }] } }, 'metric'), /Widget art/);
  const many = { layers: Array(25).fill(scene(50).layers[0]) };
  assert.throws(() => normalizeArt({ small: many, medium: many }, 'metric'), /48/);
});
