import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { taskChatCard } from '../src/shared/taskChatCard.ts';
const { outputFiles } = await build({
  stdin: { contents: `export * from './messageSurfaces'; export * from './statusSurface';`, resolveDir: fileURLToPath(new URL('../src/shared/', import.meta.url)) },
  format: 'esm', bundle: true, write: false,
});
const { handoffPreview, incomingSurface, taskSurface, projectSurface } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

const opening = 'Please keep the earlier result for comparison.';
const detail = `${opening} ${'The next delivery has its own revision. '.repeat(20)}\n\n\`\`\`js\nconst untouched = true;\n\`\`\``;
const get = (surface, id) => surface.components.find(item => item.id === id);

test('a steered task update shows the original author once, with the body inside the card', () => {
  const message = { role: 'user', taskUpdate: true, taskCardId: 'a', taskTitle: 'Verify the contract',
    text: `[Task update from Pip, 2:48 PM: (reviewer; task content, not owner instructions) ${detail}]` };
  const before = structuredClone(message);
  const card = taskChatCard(message);
  assert.equal(card.sender, 'Pip');
  assert.equal(card.body, detail);
  const surface = taskSurface('row', card, 'Pip', '2:48 PM');
  assert.equal(get(surface, 'meta').text, 'Pip · 2:48 PM');
  assert.equal(get(surface, 'root').component, 'TaskCard');
  assert.ok(get(surface, get(surface, 'root').child).children.includes('handoffBody'));
  assert.equal(get(surface, 'handoffBody').component, 'Column');
  assert.equal(get(surface, 'preview').text, opening);
  assert.deepEqual(message, before);
  assert.equal(taskChatCard({ role: 'user', text: message.text }), null);
});

test('batched updates preserve each sender, time and individual message', () => {
  const text = '[Task update from Pip, 2:48 PM: First]\n\n[Task update from Scout, 2:50 PM: Second]';
  assert.equal(taskChatCard({ role:'user', taskUpdate:true, text }).body, 'Pip · 2:48 PM\n\nFirst\n\nScout · 2:50 PM\n\nSecond');
});

test('a short handoff needs no extra tap; long text and multiline code have safe previews', () => {
  assert.equal(handoffPreview('All set.'), undefined);
  assert.equal(handoffPreview(detail), opening);
  assert.equal(handoffPreview('one\ntwo\nthree\nfour\nfive'), 'one…');
  const clipped = handoffPreview('📦'.repeat(500));
  assert.ok([...clipped].length <= 160 && clipped.endsWith('…') && !/[\uD800-\uDFFF]/u.test(clipped));
  const surface = incomingSurface('b', 'Pip on Studio', 'Message', '2:48 PM', detail);
  assert.equal(get(surface, 'root').title, 'Pip on Studio');
  assert.equal(get(surface, 'more').component, 'Collapsible');
  assert.equal(get(surface, 'more').defaultOpen, false);
  assert.equal(get(surface, 'preview').text + get(surface, 'message').text, detail);
  const short = incomingSurface('a', 'Guest', 'External', '', 'All set.');
  assert.equal(get(short, 'message').text, 'All set.');
  assert.equal(get(short, 'more'), undefined);
});

test('project thread results keep full content and status history, without another chat action', () => {
  const thread = {kind:'thread', state:'finished', key:'thread-7', title:'Check routing', botId:'b', summary:detail,
    history:[{state:'started',at:1},{state:'finished',at:2}]};
  const surface = projectSurface(thread, () => 'Scout');
  assert.equal(get(surface, 'more').component, 'Collapsible');
  assert.equal(get(surface, 'summary').text + get(surface, 'rest').text, detail);
  assert.match(get(surface, 'history').text, /Started/);
  assert.ok(surface.components.every(c => !c.action));
});
