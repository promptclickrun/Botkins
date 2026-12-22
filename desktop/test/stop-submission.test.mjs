import assert from 'node:assert/strict';
import test from 'node:test';
import { Workspace } from '../desktop/workspace.mjs';
import { Workspace as TestWorkspace } from './starter.mjs';
import { fakeClient, tempDir } from './fake-copilot.mjs';

test('a real submit binds only its initiating message before provider startup', async t => {
  const { client } = fakeClient(async () => ({ data: { content: 'done' } }));
  const ws = new TestWorkspace(tempDir(t, 'stop-submission-'), client, () => {});
  t.after(() => ws.close());
  const chat = ws.createChat(ws.state.bots[0].id);
  const turn = ws.submit(chat, 'first', { clientMessageId: 'one' });
  assert.equal(ws.active.get(chat)?.clientMessageId, 'one');
  ws.submit(chat, 'second', { clientMessageId: 'two', delivery: 'queue' });
  assert.equal(await ws.stop(chat, { submission: { clientMessageId: 'two' } }), 'unqueued');
  assert.equal(ws.active.get(chat)?.stopped, false);
  assert.equal(await ws.stop(chat, { submission: { clientMessageId: 'one' } }), true);
  await turn;
  assert.equal(ws.state.runs.find(r => r.chatId === chat).status, 'Stopped');
});

test('submission Stop cannot stop a replacement, external dispatch, or the recipient of a steer', async () => {
  const task = { clientMessageId: 'original', run: { status: 'Working' }, session: { abort() {} } };
  const ws = {
    active: new Map([['chat', task]]), queues: new Map([['chat', [{ id: 'q', clientMessageId: 'queued' }]]]),
    hostDispatch: { stop: () => assert.fail('unrelated dispatch') }, interactions: { cancel() {} },
    unqueue: Workspace.prototype.unqueue, save() {}, inbox: { recover() {} }, stopGraceMs: 500,
  };
  const stop = clientMessageId => Workspace.prototype.stop.call(ws, 'chat', { submission: { clientMessageId } });
  for (const id of ['old', 'steer', '', undefined]) assert.equal(await stop(id), false);
  assert.equal(await stop('queued'), 'unqueued');
  assert.equal(ws.queues.size, 0);
  assert.equal(task.stopped, undefined);
  assert.equal(await stop('original'), true);
  clearTimeout(task.forceStopTimer);
  assert.equal(task.stopped, true);
  ws.active.set('chat', { clientMessageId: 'replacement' });
  assert.equal(await stop('original'), false);
  ws.active.clear();
  assert.equal(await stop('original'), false);
});
