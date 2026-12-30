import assert from 'node:assert/strict';
import test from 'node:test';
import { listCrates, planShards, shardCount } from './rust-ci-shards.mjs';

test('two shards cover every current and future crate exactly once on each supported platform', () => {
  const names = [...listCrates(), 'bk-new-example'];
  assert.equal(shardCount, 2);
  for (const platform of ['Linux', 'macOS', 'Windows']) {
    const wanted = names.filter(name => platform !== 'Windows' || name !== 'bk-cli').sort();
    const plan = planShards(names, platform);
    assert.equal(plan.length, shardCount);
    assert.ok(plan.every(shard => shard.length > 0));
    assert.deepEqual(plan.flat().sort(), wanted);
    assert.deepEqual(planShards([...names].reverse(), platform), plan);
  }
});

test('the expensive test crates land in different shards when possible', () => {
  const shards = planShards(['bk-checkout', 'bk-control', 'bk-host', 'bk-bundles'], 'macOS');
  assert.notEqual(shards.findIndex(s => s.includes('bk-checkout')), shards.findIndex(s => s.includes('bk-control')));
});

test('invalid platforms and unsafe or duplicate names fail closed', () => {
  assert.throws(() => planShards(['bk-a'], 'unknown'));
  assert.throws(() => planShards(['bk-a', 'bk-a'], 'Linux'));
  assert.throws(() => planShards(['--workspace'], 'Linux'));
});
