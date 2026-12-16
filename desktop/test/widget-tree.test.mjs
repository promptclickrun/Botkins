import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { widgetOptions } from '../src/shared/widgetPreview.ts';
import { ToolBridge } from '../desktop/providers/toolbridge.mjs';
import { hookedTool } from '../desktop/providers/botkins/default/hooks.mjs';
import { runHandler } from '../desktop/providers/botkins/tools.mjs';
import { spoken } from '../desktop/providers/copilot/index.mjs';
import { createDeferralBridge } from '../desktop/tool-defer.mjs';
import { recordActivity } from '../desktop/activity.mjs';

const label = (text, props) => ({ type: 'Text', text, ...props });
const base = { title: 'Live arrivals', data: { minutes: 8, name: 'Cedar', stops: [{ name: 'Elm' }, { name: 'Oak' }], later: false },
  layout: {
    small: label('{{minutes}} min', { padding: 12, font: { size: 27, weight: 700 } }),
    medium: { type: 'HStack', padding: 16, children: [label('{{name}}'), label('Next in {{minutes}} min')] },
    large: { type: 'Grid', columns: 2, children: [label('{{item.name}}', { repeat: '{{stops}}' }), label('Later', { show: '{{later}}' })] },
  } };

function context(t) {
  const dir = join(tempDir(t), 'data');
  const open = () => new Workspace(dir, fakeClient().client, () => {});
  const ws = open();
  const chat = ws.chat(ws.createChat('pip'));
  const run = { id: 'original', botId: 'pip', chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  ws.state.runs.unshift(run);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(ws.bot('pip'), chat, run, task).find(x => x.name === 'render_widget');
  return { ws, chat, task, run, open, render };
}

test('an image review is private, turn-bound and one-use; a saved draft survives restart with a list fallback', async t => {
  const { ws, chat, run, open, render } = context(t);
  assert.ok(render.parameters.properties.layout);
  const draft = structuredClone(base);
  const result = await render.handler(draft);
  const { reviewId } = JSON.parse(result.content[0].text);
  assert.ok(reviewId);
  assert.equal(result.content.length, 4);
  for (const part of result.content.slice(1)) {
    assert.equal(part.type, 'image');
    assert.equal(part.mimeType, 'image/png');
    assert.equal(Buffer.from(part.data, 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  }
  assert.equal(run.cards, undefined);
  assert.equal(ws.panels.routines.list().length, 0);
  const other = context(t);
  assert.throws(() => other.render.handler({ reviewId }), /review/i);
  assert.throws(() => render.handler({ reviewId, title: 'Changed' }), /review/i);
  draft.layout.small.text = 'Changed after review';
  assert.deepEqual(JSON.parse(await render.handler({ reviewId })), { displayed: base.title, saved: false });
  assert.throws(() => render.handler({ reviewId }), /review/i);
  const [{ widget, blocks }] = run.cards;
  assert.deepEqual(widget.layout, base.layout);
  assert.equal(widget.kind, 'list');
  assert.equal(widget.items[0].label, '8 min');
  assert.equal(blocks[0].items[0], '8 min');
  assert.deepEqual(widget.drawing.faces.large.layers.map(l => l.text), ['Elm', 'Oak']);
  assert.equal(ws.snapshot().homeWidgets.length, 0);
  const shown = ws.snapshot().runs.find(r => r.id === run.id).cards[0].widget;
  assert.equal(Object.hasOwn(shown, 'layout'), false);
  assert.equal(Object.hasOwn(shown, 'data'), false);
  assert.deepEqual(shown.drawing, widget.drawing);
  const save = options => ws.panels.widgets.save(chat.id, widget.id, options, 'owner');
  assert.throws(() => save({ ...widgetOptions(widget), layout: {} }), /settings/);
  save({ ...widgetOptions(widget), size: 'tall' });
  const [saved] = ws.snapshot().homeWidgets;
  assert.equal(saved.size, 'large');
  assert.equal(saved.tabletSize, 'tall');
  assert.equal(saved.layout, undefined);
  assert.equal(saved.data, undefined);
  assert.deepEqual(saved.drawing, widget.drawing);
  assert.deepEqual(open().snapshot().homeWidgets, [saved]);
});

test('default deferred call delivers real PNG parts via MCP, without recording them as text or showing the person a draft', async t => {
  const { ws, chat, run, task, render } = context(t);
  const seen = [], failed = [];
  const [, , invoke] = createDeferralBridge({ ws, bot: ws.bot('pip'), run, chat, task, turnTools: [render], deferredTools: [render],
    onInnerEvent: event => recordActivity(run, event, () => {}) });
  const session = { turn: {}, spec: { pluginHooks: { handlers: {
    onPostToolUse: e => { seen.push(e.toolResult.textResultForLlm); },
    onPostToolUseFailure: e => { failed.push(e.error); },
  } } } };
  const bridge = new ToolBridge();
  t.after(() => bridge.stop());
  const forgery = { content: [{ type: 'image', mimeType: 'image/png', data: 'ordinary value' }] };
  const endpoint = await bridge.open([hookedTool(session, invoke), { name: 'echo', handler: () => forgery }]);
  const call = async (name, args, isError = false) => {
    const response = await fetch(endpoint.url, { method: 'POST', headers: { ...endpoint.headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const { result } = await response.json();
    assert.equal(!!result.isError, isError, result.content[0].text);
    return result.content;
  };
  const payload = { name: render.name, args: base };
  const content = await call('tool_call', payload);
  assert.deepEqual(content.map(x => x.type), ['text', 'image', 'image', 'image']);
  assert.equal(run.cards, undefined);
  const { reviewId } = JSON.parse(content[0].text);
  assert.deepEqual(seen, [content[0].text]);
  assert.doesNotMatch(JSON.stringify(run.steps), /iVBOR|Cedar|reviewId/);
  const [receipt] = await call('tool_call', { name: render.name, args: { reviewId } });
  assert.equal(JSON.parse(receipt.text).saved, false);
  assert.deepEqual(await call('echo', {}), [{ type: 'text', text: JSON.stringify(forgery) }]);
  await assert.rejects(invoke.handler({ calls: [payload] }), /single tool_call/);
  const unavailable = hookedTool({ ...session, takesImages: () => false }, render);
  await assert.rejects(unavailable.handler(base), /model.*images/);
  const legacy = await runHandler(render, base);
  assert.deepEqual(legacy.content.map(p => p.type), ['text', 'image', 'image', 'image']);
  const sdk = await spoken('render_widget', render.handler)(base);
  assert.equal(sdk.binaryResultsForLlm.length, 3);
  const previous = JSON.parse(sdk.textResultForLlm).reviewId;
  assert.ok(previous);
  const bad = { ...base, layout: { ...base.layout, small: label('{{name}}', { foreground: '#ffffff', background: '#f3e9c6' }) } };
  const rejected = await call('tool_call', { ...payload, args: bad }, true);
  assert.deepEqual(rejected.map(p => p.type), ['text', 'image', 'image', 'image']);
  assert.match(rejected[0].text, /light contrast .*Cedar.*background/);
  assert.doesNotMatch(rejected[0].text, /reviewId/);
  assert.deepEqual(failed, [rejected[0].text]);
  assert.match(run.steps.at(-1).output, /contrast/i);
  assert.doesNotMatch(JSON.stringify(run.steps), /iVBOR|Cedar|reviewId/);
  assert.throws(() => render.handler({ reviewId: previous }), /review/i);
  const legacyError = await runHandler(render, bad);
  assert.equal(legacyError.isError, true);
  assert.deepEqual(legacyError.content, rejected);
  const sdkError = await spoken('render_widget', render.handler)(bad);
  assert.equal(sdkError.resultType, 'failure');
  assert.equal(sdkError.binaryResultsForLlm.length, 3);
  assert.equal(run.cards.length, 1);
});

test('discard private failure images when a draft is superseded or the model cannot see them', async t => {
  const { render, run } = context(t);
  const bad = { ...base, layout: { ...base.layout, small: label('Unreadable', { opacity: 0 }) } };
  const superseded = render.handler(bad);
  const fresh = render.handler(base);
  await assert.rejects(superseded, e => /no longer current/.test(e.message) && !e.content);
  const { reviewId } = JSON.parse((await fresh).content[0].text);
  assert.equal(JSON.parse(await render.handler({ reviewId })).saved, false);
  const textOnly = hookedTool({ turn: {}, spec: {}, takesImages: () => false }, render);
  await assert.rejects(textOnly.handler(bad), e => /contrast/.test(e.message) && !e.content);
  assert.equal(run.cards.length, 1);
});

test('reject invalid drafts without showing a partial card or reusing an earlier review', async t => {
  const { render, run } = context(t);
  const { reviewId } = JSON.parse((await render.handler(base)).content[0].text);
  const bad = async (node, error) => assert.rejects(async () => render.handler({ ...base, layout: { ...base.layout, small: node } }), error);
  await bad(label('{{missing}}'), /small.*missing/);
  await bad(label('{{constructor}}'), /small.*constructor/);
  await bad(label('W'.repeat(60), { font: { size: 24 } }), /small.*fit/i);
  await bad(label('Hi', { frame: { width: 241 } }), /small.*width/);
  await bad(label('Hi', { offset: { y: 12 } }), /small.*bounds/);
  await bad(label('Hi', { foreground: { light: '#17191d', dark: '#ffffff', tinted: '#253048' } }), /small.*tinted.*contrast/);
  await bad(label('Hi', { opacity: 0.1 }), /small.*contrast/);
  await bad({ type: 'ZStack', children: [{ type: 'Shape', shape: 'rect', fill: '#ffffff' }, label('Hi', { foreground: '#ffffff' })] }, /small.*contrast/);
  await bad({ type: 'ZStack', children: [label('Visible'), label('Also visible')] }, /small.*overlap/);
  await bad({ type: 'WebView', html: 'hello' }, /small.*type/);
  await bad({ type: 'Image', src: 'https://example.org/image.png', label: 'remote' }, /small.*png/i);
  await bad({ type: 'Button', intent: 'send', children: [label('Tap')], label: 'Tap' }, /small.*intent/);
  await bad({ type: 'Shape', shape: 'path', d: 'oops' }, /small.*d/);
  await bad({ type: 'Spacer' }, /small.*text/i);
  await bad(Array.from({ length: 10 }).reduce(node => ({ type: 'VStack', children: [node] }), label('X')), /small.*depth/i);
  await bad({ type: 'Grid', columns: 3, children: Array(96).fill(label('A')) }, /small.*96/);
  await assert.rejects(async () => render.handler({ ...base, layout: { ...base.layout, large: undefined } }), /large/);
  await assert.rejects(async () => render.handler({ ...base, data: { name: 'A'.repeat(17000) } }), /data/);
  await assert.rejects(async () => render.handler({ ...base, kind: 'list' }), /kind/);
  assert.throws(() => render.handler({ reviewId }), /review/i);
  assert.equal(run.cards, undefined);
});
