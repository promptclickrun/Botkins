import test from 'node:test';
import assert from 'node:assert/strict';
import { PendingSends } from '../link-host/pending-sends';

test('unqueue before a queue echo retires only the cancelled bubble even if Send loses its reply', async () => {
  const sends = new PendingSends<{ text: string; clientMessageId: string }>();
  const ack = Promise.withResolvers<void>();
  const first = sends.send('chat', { text: 'same', clientMessageId: 'first' }, () => ack.promise);
  await sends.send('chat', { text: 'same', clientMessageId: 'second' }, async () => {});
  await sends.stop('chat', 'first', async () => 'unqueued');
  ack.reject(new Error('lost reply'));
  await first;
  assert.deepEqual(sends.rows('chat').map(m => m.clientMessageId), ['second']);
});

for (const outcome of ['echo', 'ack', 'failure', 'switch'] as const) test(`Stop overtakes Send: ${outcome}`, async () => {
  const sends = new PendingSends<{ text: string; clientMessageId: string }>();
  const item = { text: 'same', clientMessageId: 'first' };
  const ack = Promise.withResolvers<void>();
  const result = sends.send('chat', item, () => ack.promise);
  const calls: string[] = [];
  const stop = sends.stop('chat', 'first', async id => { calls.push(id); return calls.length > 1; });
  assert.deepEqual(calls, ['first']);
  await sends.send('chat', { ...item, clientMessageId: 'second' }, async () => {});
  if (outcome === 'echo') sends.observe('chat', 0, [{ ...item, role: 'user' }], []);
  if (outcome === 'switch') sends.clear();
  if (outcome === 'failure') {
    ack.reject(new Error('offline'));
    await assert.rejects(result, /offline/);
    assert.deepEqual(sends.rows('chat').map(m => m.clientMessageId), ['second']);
  } else if (outcome !== 'echo') ack.resolve();
  await stop;
  assert.deepEqual(calls, outcome === 'failure' || outcome === 'switch' ? ['first'] : ['first', 'first']);
  ack.resolve();
  await result.catch(() => {});
});
