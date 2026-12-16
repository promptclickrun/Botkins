import test from 'node:test';
import assert from 'node:assert/strict';
import { compileWidget } from '../desktop/widget-tree.mjs';
import { checkWidgetInput } from '../desktop/widget-bindings.mjs';
import { widgetBoxes } from '../desktop/widget-geometry.mjs';

const text = (text, props = {}) => ({ type: 'Text', text, ...props });
const layout = node => ({ small: node, medium: node, large: node });
const compile = (node, data = {}) => {
  const trees = layout(node);
  checkWidgetInput(trees, data, Object.keys(widgetBoxes));
  return compileWidget(trees, data).drawing.faces.small.layers;
};

test('the same readings support unrelated compositions, not a layout selected by the host', () => {
  const data = { moisture: 68, temp: 21, light: [11, 13, 18] };
  const soil = { type: 'ZStack', alignment: 'center', padding: 12, children: [
    { type: 'Ring', value: '{{moisture}}', thickness: 8 },
    text('{{moisture}}%', { font: { weight: 800, size: 26, monospacedDigits: true } }),
  ] };
  const panel = { type: 'VStack', padding: 12, children: [
    { type: 'HStack', spacing: 6, children: [text('{{temp}}°'), { type: 'Divider', frame: { width: 1 } }, text('{{moisture}}%')] },
    { type: 'Chart', style: 'area', values: '{{light}}' },
  ] };
  const ring = compile(soil, data), grid = compile(panel, data), changed = compile(soil, { ...data, moisture: 81 });
  assert.deepEqual(ring.map(l => l.type), ['path', 'path', 'text']);
  assert.deepEqual(grid.map(l => l.type), ['rect', 'path', 'path', 'text', 'text']);
  assert.equal(ring[2].text, '68%');
  assert.equal(changed[2].text, '81%');
  assert.notEqual(ring[1].d, changed[1].d);
  const frames = layers => layers.map(({ x, y, w, h }) => ({ x, y, w, h }));
  assert.deepEqual(frames(ring), frames(changed));
  assert.equal(soil.children[0].value, '{{moisture}}');
  assert.equal(compile(soil, { ...data, moisture: 0 }).length, 2);
  assert.match(compile(soil, { ...data, moisture: 100 })[1].d, /^M .* C .* Z$/);
});

test('layout arithmetic includes inset, fixed width, percentages, spacing and flexible remainder', () => {
  const parts = compile({ type: 'HStack', spacing: 5, padding: 10, children: [
    { type: 'Shape', shape: 'capsule', frame: { width: '25%', height: 15 } },
    { type: 'Shape', shape: 'circle', frame: { width: 22, height: 22 } },
    { type: 'VStack', alignment: 'trailing', children: [text('yes', { hide: '{{flag}}' }), text('no', { show: '{{flag}}' })] },
  ] }, { flag: false });
  assert.deepEqual(parts.map(l => l.type), ['rect', 'circle', 'text']);
  assert.deepEqual([parts[0].x, parts[0].y, parts[0].w, parts[0].radius], [10, 72.5, 35, 7.5]);
  assert.equal(parts[1].x, 50);
  assert.equal(parts[2].text, 'yes');
  assert.equal(parts[2].x + parts[2].w, 150);
  assert.throws(() => compile({ type: 'HStack', children: [text('yes', { frame: { width: '95%' } }), text('no', { frame: { width: 50 } })] }), /fit/);
  const wrapped = compile({ type: 'VStack', children: [text('slow down', { font: { size: 18 }, frame: { width: 61 }, minimumScale: 1, lineLimit: 2 })] });
  assert.deepEqual(wrapped.map(x => x.text), ['slow', 'down']);
});

test('whole-face roots, hidden branches and repeated legacy readings stay valid across data changes', () => {
  const group = nodes => ({ type: 'VStack', padding: 14, children: nodes });
  assert.throws(() => compile(text('Hi', { frame: { width: 60 } })), /root/);
  assert.throws(() => compile(group([text('Now'), text('Later', { show: '{{later}}', font: { size: -10 } })]), { later: false }), /font.size/);
  assert.throws(() => compile(group([text('Now'), text('{{item.name}}', { repeat: '{{items}}', foreground: 'red' })]), { items: [] }), /foreground/);
  assert.throws(() => compile(group([text('Now'), text('{{missing}}', { show: false })])), /missing/);
  const readings = ['Home', '20°', 'Office', '20°'];
  const { items } = compileWidget(layout(group(readings.map(s => text(s)))), {});
  assert.deepEqual(items.map(i => i.label), readings);
});

test('rotated marks keep a common pivot; ring arcs are contained in their local box', () => {
  const pair = mark => compile({ type: 'VStack', padding: 14, children: [text('Now'), { ...mark, frame: { width: 80, height: 80 } }] });
  const [track, fill] = pair({ type: 'Bar', value: 20, rotation: 90 });
  assert.equal(track.x + track.w / 2, fill.x + fill.w / 2);
  assert.equal(track.y + track.h / 2 - (fill.y + fill.h / 2), 32);
  for (const value of [5, 50, 51, 85, 99, 100]) {
    const [, arc] = pair({ type: 'Ring', value });
    assert.ok(arc.d.split(' ').map(Number).filter(Number.isFinite).every(x => x >= 0 && x <= 80));
  }
});

test('only checked, local assets and in-app action targets reach the display list', () => {
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGMUaStlgAEmBiSAmwMANZEBF1Wy1iAAAAAASUVORK5CYII=';
  const picture = { type: 'Image', label: 'Sample', src: png };
  const node = { type: 'VStack', children: [picture, { type: 'Icon', name: '{{icon}}', symbol: 'sun.max.fill' },
    { type: 'Button', label: 'Read', intent: 'openUsage', children: [text('Usage')] }] };
  const layers = compile(node, { icon: 'sun' });
  assert.equal(layers[0].src, png);
  assert.equal(layers[1].symbol, 'sun.max.fill');
  assert.match(layers[1].d, /^M [MLQCZ\d. -]+$/);
  assert.equal(layers.at(-1).target, 'usage');
  assert.throws(() => compile(node, { icon: 'not-a-name' }), /Phosphor/);
  assert.throws(() => compile({ ...picture, src: png.slice(0, -4) + 'AAAA' }), /PNG/);
  assert.throws(() => compile({ type: 'Link', target: 'other', label: 'Bad', children: [text('ok')] }), /target/);
  assert.throws(() => compile({ type: 'Shape', shape: 'path', d: 'M 0 0 L 200 100' }), /0 to 100/);
});

test('repeat, data and geometry budgets apply to the full expansion before delivery', () => {
  const series = Array(40).fill(2);
  const chart = { type: 'Chart', style: 'bar', values: '{{series}}' };
  assert.throws(() => compile({ type: 'ZStack', children: [chart, chart, chart, chart, text('test')] }, { series }), /160 layers/);
  const repeat = { type: 'VStack', repeat: '{{series}}', children: [{ type: 'Spacer', repeat: '{{series}}' }] };
  assert.throws(() => compile({ type: 'Grid', columns: 2, children: [repeat] }, { series }), /256 expanded/);
  assert.throws(() => compile(text('ok'), { tooLong: [...series, 1] }), /40 entries/);
  assert.throws(() => compile(text('{{name}}'), { name: 'bad\u202edata' }), /visible/);
  assert.throws(() => compile(text('{{item}}'), { item: { name: 'hi' } }), /single value/);
  assert.throws(() => compile(text('valid', { font: { size: '12px' } })), /font.size/);
  assert.throws(() => compile({ type: 'ZStack', alignment: 'center', children: [
    { type: 'Shape', shape: 'rect', frame: { width: 120, height: 120 }, rotation: 45 }, text('valid'),
  ] }), /bounds/);
  assert.throws(() => compile(text('valid', { foreground: 'red' })), /#rrggbb/);
  assert.throws(() => compile({ type: 'VStack', children: [text('A'), { type: 'Gauge', value: '0.5' }] }), /number/);
});
