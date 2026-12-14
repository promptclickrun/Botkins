import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MockBackend, seed } from '../../mobile/link-host/mock-backend.mjs';
import { usageReport } from '../../desktop/desktop/usage.mjs';

const local = new Set([
  'mainChat', 'createChat', 'markChatsRead', 'addBot', 'agents.browse', 'agents.template',
  'createProject', 'projectChat', 'addTodo', 'spaces.read', 'spaces.create', 'spaces.rename',
  'spaces.setProject', 'saveTask', 'moveTask', 'reviewTask',
]);
export const allowed = new Set([...local, 'send', 'stop', 'respond', 'startTask', 'usage', 'models', 'catalog']);
const model = { id: 'auto', name: 'Free models', provider: 'openrouter', providerName: 'OpenRouter', efforts: [], available: true };

function sample() {
  const state = seed();
  for (const project of state.projects) {
    delete project.folder;
    project.folders = [];
  }
  state.mcpServers = [];
  state.skills = { folders: [], plugins: [], disabled: [] };
  state.proactive.enabled = false;
  for (const bot of state.bots) delete bot.model;
  for (const [id, provider] of Object.entries(state.settings.providers)) provider.enabled = id === 'openrouter';
  state.settings.model = { model: model.id, provider: model.provider };
  state.chats = state.chats.filter(c => ['chat-launch', 'chat-market', 'chat-blog'].includes(c.id));
  state.runs = state.runs.filter(r => state.chats.some(c => c.id === r.chatId));
  state.tasks = state.tasks.filter(t => ['ready', 'later', 'done'].includes(t.status));
  const launch = state.chats[0];
  state.requests.push({ id: randomUUID(), kind: 'permission', chatId: launch.id, botId: launch.botId,
    title: 'Add a sample to-do?', label: 'Add "Review launch copy" to Website', detail: 'Only the demo project changes.' });
  return state;
}

async function stream(response, run, append) {
  if (!response.ok || !response.body) throw new Error('Provider unavailable');
  let buffer = '', characters = 0, finished = false;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    characters += chunk.length;
    if (characters > 2_000_000) throw new Error('Stream too large');
    const lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]' && finished) return;
      const event = JSON.parse(data);
      if (event.error) throw new Error('Provider error');
      const choice = event.choices?.[0];
      if (typeof choice?.delta?.content === 'string') append(choice.delta.content);
      if (choice?.finish_reason === 'stop') finished = true;
      if (typeof event.model === 'string') run.usage.model = event.model.slice(0, 128);
      if (Number.isSafeInteger(event.usage?.prompt_tokens) && Number.isSafeInteger(event.usage?.completion_tokens)) {
        run.usage.input = event.usage.prompt_tokens;
        run.usage.output = event.usage.completion_tokens;
      }
    }
  }
  throw new Error('Interrupted stream');
}

export function workspace(dir, fresh, chat) {
  const path = join(dir, 'sample.json');
  const fixture = new MockBackend({ state: sample(), proton: false });
  fixture.pluginsOn = false;
  if (fresh) {
    fixture.state.panels = fixture.state.panels.filter(p => !p.blocks.some(b => b.type === 'html'));
  } else {
    const saved = JSON.parse(readFileSync(path, 'utf8'));
    fixture.state = saved.state;
    fixture.spaceRecords = saved.spaces;
  }
  const { state } = fixture;
  state.streams = {};
  for (const run of state.runs) {
    // Earlier demo snapshots used the step status for an active run.
    if (run.status !== 'Working' && run.status !== 'Running') continue;
    Object.assign(run, { status: 'Interrupted', finished: Date.now(), detail: 'The demo restarted before the reply finished.' });
    const task = state.tasks.find(t => t.threadChatId === run.chatId && t.status === 'working');
    if (task) Object.assign(task, { status: 'later', updatedAt: run.finished, problem: 'Demo restarted. Start the task again.' });
  }
  const active = new Map();
  let operations = [];
  let size = 0;
  let closed = false;
  function save() {
    if (closed) return;
    const data = JSON.stringify({ state, spaces: fixture.spaceRecords });
    size = Buffer.byteLength(data);
    writeFileSync(path + '.tmp', data, { mode: 0o600 });
    renameSync(path + '.tmp', path);
    fixture.changed();
  }
  save();

  function start(room, text, options, task) {
    if (active.size >= 2 || active.has(room.id)) throw new Error('Wait for a reply before starting another.');
    if (typeof text !== 'string' || !text.trim() || text.length > 8000 || options?.attachments?.length) throw new Error('Send a text message under 8,000 characters.');
    const bot = fixture.bot(room.projectChat && options?.agent ? options.agent.botId : room.botId);
    const time = Date.now(), id = randomUUID();
    const run = { id, chatId: room.id, botId: bot.id, title: text.slice(0, 80), time, steps: [], status: 'Working', detail: '',
      usage: { input: 0, output: 0, model: 'OpenRouter Free', cost: 0 } };
    state.runs.unshift(run);
    room.messages.push({ role: 'user', text, time, runId: id, clientMessageId: options?.clientMessageId });
    room.time = time;
    if (task) Object.assign(task, { status: 'working', threadChatId: room.id, updatedAt: time, problem: undefined });
    state.streams[room.id] = '';
    const controller = new AbortController();
    active.set(room.id, controller);
    save();
    const messages = [{ role: 'system', content: `You are ${bot.name}, ${bot.role}. ${bot.instructions}\nThis is a demo. Only answer in text. You cannot take external actions or use devices, tools or files.` },
      ...room.messages.slice(-10).map(m => ({ role: m.role, content: m.text.slice(0, 8000) }))];
    async function finish() {
      let answer;
      try {
        const response = await chat({ messages }, { signal: controller.signal });
        await stream(response, run, piece => {
          if (controller.signal.aborted || state.streams[room.id].length + piece.length > 32000) throw new Error('Reply stopped');
          state.streams[room.id] += piece;
          fixture.changed();
        });
        answer = state.streams[room.id];
        if (!answer.trim() || controller.signal.aborted) throw new Error('No reply');
        run.status = 'Completed';
      } catch {
        run.status = controller.signal.aborted ? 'Stopped' : 'Needs you';
        answer = controller.signal.aborted ? 'Reply stopped.' : 'Free chat is temporarily unavailable. Try again later.';
        run.detail = answer;
      }
      if (closed) return;
      active.delete(room.id);
      delete state.streams[room.id];
      room.time = run.finished = Date.now();
      room.messages.push({ role: 'assistant', text: answer, time: room.time, runId: id, botId: bot.id });
      if (task) Object.assign(task, { updatedAt: room.time }, run.status === 'Completed'
        ? { status: 'done', result: answer, problem: undefined } : { status: 'later', problem: answer });
      save();
    }
    void finish().catch(() => console.error('Could not persist demo reply'));
  }

  function runTask(id) {
    const task = state.tasks.find(t => t.id === id);
    if (!task?.botId || active.has(task.threadChatId)) throw new Error('Choose an available bot task.');
    if (active.size >= 2) throw new Error('Wait for a reply before starting another.');
    const room = fixture.chat(task.threadChatId || fixture.handlers.createChat.call(fixture, task.botId));
    room.title = task.title;
    start(room, `${task.title}\n${task.body ?? ''}`, null, task);
  }

  return {
    capabilities: ['main-chat-v1', 'agent-templates-v1', 'spaces-v1', 'project-chat-v1', 'models-v2', 'mark-chats-read-v1'],
    info: () => ({ app: 'botkins', version: '1.0.0-demo', platform: 'linux' }),
    subscribe: fn => fixture.subscribe(fn), snapshot: () => fixture.snapshot(), spaces: fixture.spaces,
    close() {
      closed = true;
      for (const controller of active.values()) controller.abort();
    },
    async call(method, args) {
      if (closed || !allowed.has(method)) throw new Error('Unavailable in this demo.');
      const [first, second, options] = args;
      if (method === 'models') return [model];
      if (method === 'catalog') return { choices: [], servers: [], plugins: [] };
      if (method === 'usage') return usageReport(state, { days: first, botId: second?.botId, chatId: second?.chatId });
      if (method === 'stop') return active.get(first)?.abort();
      if (['agents.browse', 'agents.template', 'spaces.read'].includes(method)) return fixture.call(method, args);
      const now = Date.now();
      operations = operations.filter(t => t > now - 60_000);
      if (operations.length >= 90) throw new Error('Wait a minute before making more changes.');
      operations.push(now);
      if (size >= 2_000_000) throw new Error('This demo is full. End it and start a new demo.');
      if (method === 'send') return start(fixture.chat(first), second, options);
      if (method === 'startTask') return runTask(first);
      if (method === 'respond') {
        const request = state.requests.find(r => r.id === first);
        if (!request) throw new Error('This request has ended.');
        if (['approve', 'today', 'remember'].includes(second?.action)) fixture.handlers.addTodo.call(fixture, 'p1', 'Review launch copy');
        else if (!['deny', 'deny_always', 'cancel'].includes(second?.action)) throw new Error('Choose Allow or Deny.');
        state.requests = [];
        save();
        return;
      }
      if (!local.has(method)) throw new Error('Unavailable in this demo.');
      if (method === 'addBot' && first.bundle) throw new Error('Choose a standalone demo bot.');
      const result = await fixture.call(method, args);
      save();
      if (method === 'saveTask' || method === 'moveTask') {
        const task = state.tasks.find(t => t.id === (result ?? first));
        if (task?.botId && task.status === 'ready') runTask(task.id);
      }
      return result;
    },
  };
}
