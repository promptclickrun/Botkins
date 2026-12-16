import assert from 'node:assert/strict';
import test from 'node:test';
import { compileWidget } from '../desktop/widget-tree.mjs';
import { reviewWidget } from '../desktop/widget-review.mjs';

const text = (text, props) => ({ type: 'Text', text, ...props });
const layout = small => ({ small, medium: text('Moon'), large: text('Moon') });
const compile = (small, data = {}) => compileWidget(layout(small), data);
const stack = (...children) => ({ type: 'ZStack', alignment: 'center', background: '#101830', foreground: '#ffffff', children });
const circle = { type: 'Shape', shape: 'circle', fill: '#f3e9c6', frame: { width: '70%', height: '70%' } };

test('#1127: reject white readings and pale captions on cream, accept the same art moved clear', async () => {
  const reading = text('{{lit}}%', { font: { size: 20 } });
  const caption = text('Moon', { foreground: '#c9d2ea', font: { size: 12 } });
  const lines = { type: 'VStack', frame: { height: 48 }, offset: { y: -34 }, padding: { leading: 8 }, children: [reading, caption] };
  const face = { ...stack(circle, lines), alignment: 'leading' };
  const data = { lit: 68 };
  const problem = /small\.children\[1\]\.children\[0\].*light contrast .*68%.*circle.*small\.children\[0\].*3:1.*foreground/i;
  assert.throws(() => compile(face, data), problem);
  await assert.rejects(reviewWidget({}, layout(face), data, false), e => problem.test(e.message) && !e.images && !e.content);
  const captionOnly = { ...lines, children: [{ type: 'Spacer' }, caption] };
  assert.throws(() => compile({ ...face, children: [circle, captionOnly] }), /Moon.*circle.*4\.5:1/i);

  const moved = { ...face, children: [{ ...circle, offset: { x: 48, y: 24 } }, lines] };
  const { drawing } = compile(moved, data);
  assert.deepEqual(drawing.faces.small.layers.map(l => l.text), [undefined, '68%', 'Moon']);
  assert.deepEqual((await reviewWidget({}, layout(moved), data, true)).drawing, drawing);
});

test('use the fitted point size, bold weight and unrounded WCAG ratio', async () => {
  const label = (size, weight = 400, foreground = '#888888') => text('Test', { background: '#ffffff', foreground, font: { size, weight } });
  for (const node of [label(18), label(14, 700), label(14, 900), label(12, 400, '#767676')]) compile(node);
  await reviewWidget({}, layout(label(18)), {}, false);
  for (const node of [label(17.99), label(14, 600), label(13.99, 900), label(12, 400, '#777777')]) {
    assert.throws(() => compile(node), /Test.*small\.background.*4\.5:1/);
  }
  assert.throws(() => compile(label(18, 700, '#999999')), /3:1/);
  assert.throws(() => compile(label(12, 400, '#767588')), /4\.49.*4\.5:1/); // 4.496:1, not a pass
  assert.throws(() => compile({ type: 'VStack', background: '#ffffff', children: [
    { ...label(18), frame: { height: 20 } },
  ] }), /4\.5:1/);
});

test('a full-canvas gradient can fail on the centered iPad fallback alone', () => {
  const large = text('Moon', { foreground: '#ffffff', padding: { leading: 110 },
    background: { colors: ['#000000', '#ffffff'], angle: 0 } });
  const faces = { ...layout(text('Moon')), large };
  assert.throws(() => compileWidget(faces, {}), /large.*extraLarge fallback.*Moon.*large\.background/);
  compileWidget({ ...faces, extraLarge: text('Moon') }, {});
});

test('use actual compositing, not mark bounds, and identify the painted source in each mode', () => {
  const ink = text('Now');
  for (const mode of ['light', 'dark', 'tinted']) {
    const fill = { light: '#101830', dark: '#101830', tinted: '#101830', [mode]: '#f3e9c6' };
    const ring = { type: 'Gauge', value: 100, thickness: 5, fill: '#ffffff' };
    const scene = stack(ink, { ...circle, fill }, ring, { ...circle, opacity: 0 });
    assert.throws(() => compile(scene), new RegExp(`${mode} contrast .*Now.*circle.*children\\[1\\]`));
    compile(stack(ring, ink)); // the empty center reveals the dark surface
  }
  compile(stack({ ...circle, opacity: .25 }, ink));
  assert.throws(() => compile(stack({ ...circle, opacity: .25 }, { ...circle, opacity: .4 }, ink)), /circle.*children\[1\]/);
  compile(stack(circle, { type: 'VStack', background: '#000000', children: [ink] }));
  assert.throws(() => compile(stack({ type: 'VStack', background: '#ffffff', children: [ink] })), /Now.*children\[0\]\.background/);
  assert.throws(() => compile(stack({ type: 'VStack', opacity: .3, children: [ink] })), /Now.*background/);
  assert.throws(() => compile(stack({ type: 'Gauge', value: 100, thickness: 80 }, ink)), /Now.*Gauge/);
  const src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAFElEQVR4nGMUaStlgAEmBiSAmwMANZEBF1Wy1iAAAAAASUVORK5CYII=';
  assert.throws(() => compile(stack({ type: 'Image', label: 'Teal', src }, text('Now', { foreground: '#148675' }))), /Now.*Image/);
  compile(stack({ type: 'Image', label: 'Teal', src, opacity: .05 }, ink));
});

test('sample the full rotated line, including edge pixels, without filling its bounding box', () => {
  const mark = { type: 'Shape', shape: 'rect', frame: { width: 4, height: 2 }, fill: '#ffffff' };
  const line = text('Rotated', { font: { size: 20 }, rotation: 45 });
  compile(stack({ ...mark, offset: { x: -22, y: 22 } }, line));
  assert.throws(() => compile(stack({ ...mark, offset: { x: 22, y: 22 } }, line)), /Rotated.*rect/);
  assert.throws(() => compile(stack({ ...mark, offset: { y: 11 } }, { ...line, rotation: 0 })), /Rotated.*rect/);
});
