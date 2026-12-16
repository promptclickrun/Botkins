import { bindTree, choice, fail, number, object } from './widget-bindings.mjs';
import { widgetBoxes } from './widget-geometry.mjs';
import { accessibleLabel, color, marks, paint } from './widget-marks.mjs';
import { checkContrast } from './widget-raster.mjs';
import { textStyle, typeset } from './widget-type.mjs';

const paper = { light: '#ffffff', dark: '#16181c', tinted: '#253048' };
const ink = { light: '#17191d', dark: '#f5f7fa', tinted: '#ffffff' };
const round = n => Math.round(n * 1000) / 1000;
const alignments = ['leading', 'center', 'trailing'];
const fraction = alignment => alignments.indexOf(alignment) / 2;

function contentBox(box, { padding = 0, path }) {
  const keys = ['leading', 'top', 'trailing', 'bottom'];
  if (typeof padding !== 'number') object(padding, `${path}.padding`, keys);
  const [l, t, r, b] = keys.map(key => number(typeof padding === 'number' ? padding : padding[key] ?? 0, `${path}.padding.${key}`, 0, 700));
  if (box.w <= l + r || box.h <= t + b) fail(`${path}.padding`, 'leave space for the content');
  return { x: box.x + l, y: box.y + t, w: box.w - l - r, h: box.h - t - b };
}

function requested(node, key, available) {
  const frame = object(node.frame ?? {}, `${node.path}.frame`, ['width', 'height']);
  const value = frame[key];
  if (value === undefined || value === 'max') return;
  const n = typeof value === 'string' && /^\d{1,3}(?:\.\d+)?%$/.test(value) ? parseFloat(value) * available / 100 : value;
  return number(n, `${node.path}.frame.${key}`, .1, available);
}

// Fixed sizes and percentages are allocated first. The remaining siblings
// share the free space; a longer reading never moves a neighbouring column.
function arrange(node, box, alignment, visit) {
  const { type, children, path } = node;
  const spacing = number(node.spacing ?? 0, `${path}.spacing`, 0, 200);
  const horizontal = type === 'HStack', vertical = type === 'VStack', grid = type === 'Grid';
  const cols = grid ? number(node.columns, `${path}.columns`, 1, 16, true) : 1;
  if (!children.length) return;
  const rows = Math.ceil(children.length / cols);
  const colW = grid ? (box.w - spacing * (cols - 1)) / cols : box.w;
  const rowH = grid ? (box.h - spacing * (rows - 1)) / rows : box.h;
  const sizes = children.map(child => ({ w: requested(child, 'width', colW), h: requested(child, 'height', rowH) }));
  let space = 0, cursor = 0;
  if (horizontal || vertical) {
    const extents = sizes.map(s => horizontal ? s.w : s.h);
    const free = (horizontal ? box.w : box.h) - spacing * (sizes.length - 1) - extents.reduce((n, s) => n + (s ?? 0), 0);
    const flexible = extents.filter(v => v === undefined).length;
    if (free < -.001 || (flexible && free < .1 * flexible)) fail(path, `children do not fit; reduce ${horizontal ? 'widths' : 'heights'} or spacing`);
    if (flexible) space = free / flexible;
    else cursor = free * (vertical ? .5 : fraction(alignment));
  }
  children.forEach((child, i) => {
    const w = sizes[i].w ?? (horizontal ? space : colW), h = sizes[i].h ?? (vertical ? space : rowH);
    if (w <= 0 || h <= 0) fail(child.path, 'no space left in the grid');
    const x = box.x + (horizontal ? cursor : (grid ? (i % cols) * (colW + spacing) : 0) + (colW - w) * fraction(alignment));
    const y = box.y + (vertical ? cursor : (grid ? Math.floor(i / cols) * (rowH + spacing) : 0) + (rowH - h) / 2);
    visit(child, { x, y, w, h });
    cursor += (horizontal ? w : h) + spacing;
  });
}

function bounds({ x, y, w, h }, degrees) {
  if (!degrees) return { x, y, w, h };
  const c = Math.abs(Math.cos(degrees * Math.PI / 180)), s = Math.abs(Math.sin(degrees * Math.PI / 180));
  const width = w * c + h * s, height = w * s + h * c;
  return { x: x + (w - width) / 2, y: y + (h - height) / 2, w: width, h: height };
}
function overlaps(a, b) {
  return a.x < b.x + b.w - .01 && b.x < a.x + a.w - .01 && a.y < b.y + b.h - .01 && b.y < a.y + a.h - .01;
}

// Check static modifiers even when a repeat is empty or show is false. A
// binding inside an empty repeat can only be value-checked once it has an item.
function checkStatic(raw, path) {
  const node = { ...raw, path };
  const box = { x: 0, y: 0, w: 700, h: 700 };
  contentBox(box, node);
  requested(node, 'width', 700);
  requested(node, 'height', 700);
  if (node.background !== undefined) paint(node.background, `${path}.background`);
  if (node.foreground !== undefined) color(node.foreground, `${path}.foreground`);
  if (node.offset !== undefined) {
    object(node.offset, `${path}.offset`, ['x', 'y']);
    for (const key of ['x', 'y']) number(node.offset[key] ?? 0, `${path}.offset.${key}`, -700, 700);
  }
  if (node.opacity !== undefined) number(node.opacity, `${path}.opacity`, 0, 1);
  if (node.rotation !== undefined) number(node.rotation, `${path}.rotation`, -360, 360);
  if (node.cornerRadius !== undefined) number(node.cornerRadius, `${path}.cornerRadius`, 0, 700);
  if (node.accent !== undefined) choice(node.accent, `${path}.accent`, [true, false]);
  if (node.alignment !== undefined) choice(node.alignment, `${path}.alignment`, alignments);
  if (node.spacing !== undefined) number(node.spacing, `${path}.spacing`, 0, 200);
  switch (node.type) {
    case 'Text': textStyle(node); break;
    case 'Grid': number(node.columns, `${path}.columns`, 1, 16, true); break;
    case 'Link': case 'Button':
      if (node.type === 'Link') choice(node.target, `${path}.target`, ['chat', 'usage']);
      else choice(node.intent, `${path}.intent`, ['openChat', 'openUsage']);
      accessibleLabel(node.label, path);
      break;
    case 'HStack': case 'VStack': case 'ZStack': break;
    default:
      for (const [key, example] of Object.entries({ value: 1, max: 100, values: [0, 1], name: 'sun' })) {
        if (typeof node[key] === 'string' && /^\{\{[\w.]+\}\}$/.test(node[key])) node[key] = example;
      }
      marks(node, box, ink, false);
  }
}

function compose(family, root, data, sources) {
  const [width, height] = widgetBoxes[family];
  const tree = bindTree(root, data, family, checkStatic);
  const layers = [], labels = [], actions = [];
  const background = paint(tree.background ?? paper, `${family}.background`);
  const checkBounds = (b, path) => {
    if (b.x < -.01 || b.y < -.01 || b.x + b.w > width + .01 || b.y + b.h > height + .01)
      fail(path, `outside ${width}×${height} bounds; check frame, offset and rotation`);
  };
  function visit(node, frame, parent) {
    const { type, path, children } = node;
    const rotation = number(node.rotation ?? 0, `${path}.rotation`, -360, 360);
    const opacity = parent.opacity * number(node.opacity ?? 1, `${path}.opacity`, 0, 1);
    const accent = choice(node.accent ?? parent.accent, `${path}.accent`, [true, false]);
    const alignment = choice(node.alignment ?? parent.alignment, `${path}.alignment`, alignments);
    const foreground = color(node.foreground ?? parent.foreground, `${path}.foreground`);
    const offset = object(node.offset ?? {}, `${path}.offset`, ['x', 'y']);
    frame.x += number(offset.x ?? 0, `${path}.offset.x`, -width, width);
    frame.y += number(offset.y ?? 0, `${path}.offset.y`, -height, height);
    checkBounds(frame, path);
    const radius = number(node.cornerRadius ?? 0, `${path}.cornerRadius`, 0, 700);
    function emit(layer, source = `${type === 'Shape' ? node.shape : type} (${path})`) {
      if (layers.length >= 160) fail(path, 'reduce the drawing to 160 layers per family');
      if (rotation) {
        // Clients rotate each layer about its own center. Orbit that center
        // about the node pivot first so compound marks stay joined.
        const angle = rotation * Math.PI / 180, c = Math.cos(angle), s = Math.sin(angle);
        const dx = layer.x + layer.w / 2 - (frame.x + frame.w / 2);
        const dy = layer.y + layer.h / 2 - (frame.y + frame.h / 2);
        layer.x += dx * (c - 1) - dy * s;
        layer.y += dy * (c - 1) + dx * s;
      }
      const b = bounds(layer, rotation);
      checkBounds(b, path);
      if (layer.type === 'text') {
        if (labels.some(t => overlaps(b, t.bounds))) fail(path, 'text would overlap another line');
        const dx = Math.max(0, 21 - Math.min(b.x, width - b.x - b.w));
        const dy = Math.max(0, 21 - Math.min(b.y, height - b.y - b.h));
        if (Math.hypot(dx, dy) > 22) fail(path, 'add padding to avoid the rounded corners');
        labels.push({ path, layer, bounds: b });
      }
      const alpha = (layer.opacity ?? 1) * opacity;
      if (alpha !== 1) layer.opacity = alpha;
      if (accent) layer.accent = true;
      if (rotation) layer.rotation = rotation;
      for (const key of ['x', 'y', 'w', 'h', 'fontSize', 'opacity']) if (key in layer) layer[key] = round(layer[key]);
      if (layer.type !== 'text' && layer.type !== 'action') sources.set(layer, source);
      layers.push(layer);
    }
    if (node !== tree && node.background !== undefined) emit({ ...frame, type: 'rect', radius, fill: paint(node.background, `${path}.background`) }, `${path}.background`);
    const box = contentBox(frame, node);
    if (children) {
      const action = type === 'Button' || type === 'Link';
      if (action && (children.length !== 1 || parent.action)) fail(path, 'give each action one child and do not nest actions');
      const first = layers.length;
      arrange(node, box, alignment, (child, rect) => visit(child, rect, { alignment, foreground, opacity, accent, type, action: parent.action || action }));
      if (action) {
        const target = type === 'Link' ? choice(node.target, `${path}.target`, ['chat', 'usage']) :
          choice(node.intent, `${path}.intent`, ['openChat', 'openUsage']) === 'openUsage' ? 'usage' : 'chat';
        if (family === 'small' && actions.length) fail(path, 'use only one action in a small widget');
        if (actions.length >= 12) fail(path, 'use up to 12 action targets per size');
        if (!layers.slice(first).some(l => (l.opacity ?? 1) > .1 && overlaps(l, frame))) fail(path, 'give the target visible content');
        if (opacity < .5 || frame.w < 44 || frame.h < 44 || actions.some(other => overlaps(other, frame))) fail(path, 'give each action a separate visible 44×44 target');
        actions.push(frame);
        emit({ ...frame, type: 'action', target, label: accessibleLabel(node.label, path) });
      }
    } else if (type === 'Text') typeset(node, box, foreground, alignment).forEach(layer => emit(layer));
    else marks(node, box, foreground, parent.type === 'HStack').forEach(layer => emit(layer));
  }
  const w = requested(tree, 'width', width) ?? width, h = requested(tree, 'height', height) ?? height;
  if (w !== width || h !== height) fail(family, 'the root must fill its size; move the frame onto a child');
  visit(tree, { x: 0, y: 0, w, h }, { opacity: 1, accent: false, foreground: ink, alignment: 'leading' });
  if (!labels.length) fail(family, 'include readable text, even if the device hides artwork');
  // Keep readings above decoration. Order is stable inside each plane, so the
  // surface used for contrast is also the one behind the text on every device.
  const plane = layer => layer.type === 'action' ? 2 : layer.type === 'text' ? 1 : 0;
  layers.sort((a, b) => plane(a) - plane(b));
  return { face: { width, height, background, layers }, labels };
}

export function compileWidget(layout, data) {
  const drawing = { version: 1, faces: {} }, text = {};
  const sources = new Map(); // Diagnostic paths stay out of the versioned drawing.
  const fallback = [];
  for (const family of Object.keys(widgetBoxes)) if (Object.hasOwn(layout, family)) {
    const { face, labels } = compose(family, layout[family], data, sources);
    drawing.faces[family] = face;
    text[family] = labels;
    const earlier = new Set(fallback);
    for (const { layer } of labels) {
      const label = Array.from(layer.text).slice(0, 120).join('');
      if (!earlier.has(label) && fallback.length < 8) fallback.push(label);
    }
  }
  if (Buffer.byteLength(JSON.stringify(drawing)) > 96 * 1024) fail('layout', 'keep the expanded drawings under 96 KiB; reduce repeats, icons or paths');
  checkContrast(drawing.faces, text, sources);
  const items = fallback.map(label => ({ label }));
  return { drawing, items, text };
}
