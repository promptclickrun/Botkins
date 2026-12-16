// A tree is content, never a program. Only these leaf properties read values. In
// particular, a refresh cannot supply actions, artwork markup, styles or node types.
const container = ['children', 'spacing'];
const meter = ['value', 'max', 'track', 'thickness', 'fill'];
const fields = {
  VStack: container, HStack: container, ZStack: container, Grid: [...container, 'columns'], Spacer: [],
  Text: ['text', 'font', 'lineLimit', 'minimumScale'], Icon: ['name', 'symbol', 'weight'],
  Shape: ['shape', 'fill', 'd', 'stroke', 'strokeWidth'], Gauge: meter, Ring: meter, Bar: meter,
  Chart: ['style', 'values', 'thickness', 'fill'], Divider: ['thickness'], Image: ['src', 'label'],
  Link: ['target', 'label', 'children'], Button: ['intent', 'label', 'children'],
};
const common = ['type', 'frame', 'padding', 'alignment', 'background', 'foreground', 'cornerRadius', 'opacity', 'offset', 'accent', 'repeat', 'show', 'hide'];
const dynamic = ['text', 'name', 'label', 'value', 'max', 'values'];
const pathPart = /^(?:[A-Za-z_][A-Za-z0-9_]*|\d+)$/;
const validKey = key => pathPart.test(key) && !['constructor', 'prototype', '__proto__'].includes(key);
const token = /\{\{([^{}]*)\}\}/g;

export function fail(path, message) { throw new Error(`Widget ${path}: ${message}.`); }
export function object(value, path, allowed) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail(path, 'expected a plain object');
  const extra = allowed && Object.keys(value).find(k => !allowed.includes(k));
  if (extra !== undefined) fail(`${path}.${extra}`, `unknown property; use ${allowed.join(', ')}`);
  return value;
}
export function number(n, path, min, max, integer = false) {
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
    fail(path, `expected ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`);
  return n;
}
export function choice(value, path, choices) {
  if (!choices.includes(value)) fail(path, `choose ${choices.join(', ')}`);
  return value;
}

function checkJSON(value, path, depth, data) {
  if (depth > (data ? 8 : 26)) fail(path, data ? 'limit data to eight levels' : 'reduce the layout depth');
  if (Array.isArray(value)) {
    if (data && value.length > 40) fail(path, 'use at most 40 entries');
    value.forEach((v, i) => checkJSON(v, `${path}[${i}]`, depth + 1, data));
  } else if (value && typeof value === 'object') {
    object(value, path);
    for (const [k, v] of Object.entries(value)) {
      if (!validKey(k) || k.length > 60) fail(path, 'use short keys made of letters, digits and underscores');
      checkJSON(v, `${path}.${k}`, depth + 1, data);
    }
  } else if (typeof value === 'number') number(value, path, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
  else if (typeof value === 'string') {
    if (!value.isWellFormed() || /[\p{Cc}\p{Cf}\ufffe\uffff]/u.test(value)) fail(path, 'use plain visible text');
  } else if (value !== null && typeof value !== 'boolean') fail(path, 'use plain JSON data');
}

export function checkWidgetInput(layout, data, families, scrub = s => s) {
  object(layout, 'layout', families);
  for (const family of ['small', 'medium', 'large']) if (!layout[family]) fail(`layout.${family}`, 'supply a complete tree');
  object(data, 'data');
  for (const [name, value, limit] of [['layout', layout, 48], ['data', data, 16]]) {
    let json;
    try { json = JSON.stringify(value); } catch { fail(name, 'use bounded, acyclic JSON'); }
    if (Buffer.byteLength(json) > limit * 1024) fail(name, `keep it under ${limit} KiB`);
    if (scrub(json) !== json) fail(name, 'remove private values');
    checkJSON(value, name, 1, name === 'data');
  }
}

function resolve(value, scope, where, interpolate) {
  if (typeof value !== 'string') return value;
  const read = key => {
    let v = scope;
    for (const part of key.split('.')) {
      if (!validKey(part) || !v || typeof v !== 'object' || !Object.hasOwn(v, part)) fail(where, `unresolved binding {{${key}}}`);
      v = v[part];
    }
    if (v == null) fail(where, `missing value for {{${key}}}`);
    return v;
  };
  const exact = /^\{\{([^{}]*)\}\}$/.exec(value);
  if (exact && !interpolate) return read(exact[1]);
  if (/\{\{|\}\}/.test(value.replace(token, ''))) fail(where, 'use {{key}} or {{item.key}} for a binding');
  let used = 0;
  return value.replace(token, (_, key) => {
    const v = read(key);
    if (typeof v === 'object') fail(where, `{{${key}}} needs a single value`);
    used += String(v).length;
    if (used > 320) fail(where, 'shorten the bound text to 320 characters');
    return String(v);
  });
}

// Bound both the authored tree (including hidden branches) and each expansion.
// Repeats share a work budget even when their contents are hidden or empty.
export function bindTree(root, data, family, checkStatic) {
  let count = 0;
  function check(node, path, depth) {
    if (depth > 10) fail(path, 'maximum depth is 10');
    if (++count > 96) fail(path, 'maximum 96 nodes per size');
    object(node, path);
    const type = choice(node.type, `${path}.type`, Object.keys(fields));
    const kids = fields[type].includes('children');
    object(node, path, [...common, ...fields[type], ...(kids ? [] : ['rotation'])]);
    if (depth === 1 && (node.repeat !== undefined || node.hide !== undefined || node.show !== undefined)) fail(path, 'the root must always be present');
    if (node.hide !== undefined && node.show !== undefined) fail(path, 'use show or hide, not both');
    checkStatic(node, path);
    if (kids) {
      if (!Array.isArray(node.children) || !node.children.length) fail(path, 'supply at least one child');
      node.children.forEach((child, i) => check(child, `${path}.children[${i}]`, depth + 1));
    }
  }
  check(root, family, 1);
  let work = 0;
  function expand(raw, path, scope) {
    if (++work > 256) fail(path, 'reduce repeats to at most 256 expanded nodes per size');
    if (raw.repeat !== undefined) {
      const entries = resolve(raw.repeat, scope, `${path}.repeat`);
      if (!Array.isArray(entries) || entries.length > 40) fail(path, 'repeat needs a binding to an array of up to 40 values');
      const { repeat, ...child } = raw;
      return entries.flatMap((item, index) => expand(child, `${path}.repeat[${index}]`, { ...scope, item, index }));
    }
    let hidden = false;
    for (const key of ['show', 'hide']) if (raw[key] !== undefined) {
      const on = resolve(raw[key], scope, `${path}.${key}`);
      if (typeof on !== 'boolean') fail(`${path}.${key}`, 'use a boolean binding');
      if (on === (key === 'hide')) hidden = true;
    }
    const node = { ...raw, path };
    for (const key of dynamic) if (raw[key] !== undefined) {
      node[key] = resolve(raw[key], scope, `${path}.${key}`, key === 'label' || key === 'text');
    }
    if (raw.children) node.children = raw.children.flatMap((child, i) => expand(child, `${path}.children[${i}]`, scope));
    return hidden ? [] : [node];
  }
  return expand(root, family, data)[0];
}
