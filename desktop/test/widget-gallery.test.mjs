// WIDGET_GALLERY_OUT also exports the exact checked snapshot for the simulator
// fixture. Proof images stay outside the application and the source tree.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { widgetOptions, widgetSizes } from '../src/shared/widgetPreview.ts';
import { widgetFace } from '../src/shared/widgetFace.ts';
import { reviewWidget } from '../desktop/widget-review.mjs';
import { designs } from './fixtures/widget-designs.mjs';

const out = process.env.WIDGET_GALLERY_OUT;
const write = (name, value) => {
  if (!out) return;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, name), Buffer.isBuffer(value) ? value : JSON.stringify(value, null, 2));
};

for (const key of ['weather', 'trip', 'ticker']) test(`Custom Home Screen design: ${designs[key].request}`, async t => {
  const { args, nextData } = designs[key];
  assert.equal(args.kind, undefined);
  const ws = new Workspace(join(tempDir(t), 'data'), fakeClient().client, () => {});
  const chat = ws.chat(ws.createChat('pip'));
  const run = { id: key, botId: 'pip', chatId: chat.id, steps: [], time: Date.now() };
  const task = { run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  ws.state.runs.unshift(run);
  const tool = ws.panels.tools(ws.bot('pip'), chat, run, task).find(x => x.name === 'render_widget');
  const { content } = await tool.handler(args);
  const { reviewId, appearances, families } = JSON.parse(content[0].text);
  assert.deepEqual(appearances, ['light', 'dark', 'tinted']);
  assert.deepEqual(families, widgetSizes.map(s => s.value));
  assert.equal(new Set(families.map(f => JSON.stringify(args.layout[f]))).size, 5);
  assert.equal(run.cards, undefined);
  for (const [i, mode] of appearances.entries()) write(`${key}-${mode}.png`, Buffer.from(content[i + 1].data, 'base64'));
  assert.deepEqual(JSON.parse(await tool.handler({ reviewId })), { displayed: args.title, saved: false });
  const [card] = run.cards;
  ws.panels.widgets.save(chat.id, card.id, widgetOptions(card.widget), 'owner');
  const [widget] = ws.snapshot().homeWidgets;
  assert.deepEqual(card.widget.layout, args.layout);
  assert.equal(widget.kind, 'list');
  assert.ok(widget.items[0].label);
  const after = await reviewWidget(ws, card.widget.layout, nextData, false);
  assert.deepEqual(after.layout, args.layout);
  assert.notDeepEqual(after.data, args.data);
  for (const family of families) {
    const face = widget.drawing.faces[family];
    assert.notDeepEqual(after.drawing.faces[family], face, `${family} must display a live value`);
    const sample = widgetFace(widget, { ...widgetOptions(widget), size: family }, false);
    assert.ok(sample.description.includes(face.layers.find(l => l.type === 'text').text));
    assert.doesNotMatch(sample.svg, /NaN|Infinity|\{\{/);
  }
  write(`${key}.json`, widget);
  write(`${key}-input.json`, args);
  write(`${key}-refresh.json`, { ...widget, drawing: after.drawing, items: after.items });
  write(`${key}-data.json`, nextData);
});
