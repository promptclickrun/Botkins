import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';
import { skillSupport } from '../desktop/providers/skills.mjs';

test('bundled Home Screen skill is discoverable and its examples produce unsaved native previews', async t => {
  const ws = new Workspace(join(tempDir(t), 'data'), fakeClient().client, () => {});
  const bot = ws.bot('pip');
  const skills = skillSupport({ skills: ws.integrations.skillsFor(bot) }).list;
  assert.ok(skills.some(s => s.name === 'home-screen-widget'));
  const text = readFileSync(new URL('../desktop/skills/home-screen-widget/SKILL.md', import.meta.url), 'utf8');
  const examples = [...text.matchAll(/```json\n([\s\S]*?)```/g)].map(m => JSON.parse(m[1]));
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: 'preview', botId: bot.id, chatId: chat.id, time: Date.now(), steps: [] };
  const task = { run };
  ws.active.set(chat.id, task);
  t.after(() => ws.active.delete(chat.id));
  const render = ws.panels.tools(bot, chat, run, task).find(tool => tool.name === 'render_widget');
  for (const example of examples) await render.handler(example);
  assert.deepEqual(run.cards.map(card => card.widget.kind), ['agenda', 'metric', 'list', 'metric', 'score', 'groceries']);
  const art = run.cards[3].widget.art;
  assert.equal(art.layers.find(l => l.type === 'ring').bind, 'first');
  assert.equal(run.cards[3].widget.style, 'ink', 'an app without art support gets a dark stock style for a dark scene');
  assert.equal(ws.snapshot().homeWidgets.length, 0);
});
