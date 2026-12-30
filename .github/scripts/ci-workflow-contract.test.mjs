import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = name => readFileSync(new URL('../workflows/' + name, import.meta.url), 'utf8');
const job = (workflow, name) => {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `missing job ${name}`);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n  [a-z][\w-]*:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
};
test('OTA export and parallel tests both gate signing, and rollback needs only prepare', () => {
  const workflow = read('mobile-ota.yml');
  const prepare = job(workflow, 'prepare'), tests = job(workflow, 'mobile-tests'), sign = job(workflow, 'sign');
  assert.match(prepare, /expo export/);
  assert.doesNotMatch(prepare, /node --import tsx --test/);
  assert.match(tests, /shard: \[1, 2, 3\]/);
  assert.match(tests, /--test-shard=.*tests\/\*\.test\.ts/);
  assert.match(tests, /inputs\.operation == 'publish'/);
  assert.match(sign, /needs: \[prepare, mobile-tests\]/);
  assert.match(sign, /needs\.prepare\.result == 'success'/);
  assert.match(sign, /inputs\.operation == 'publish' && needs\.mobile-tests\.result == 'success'/);
  assert.match(sign, /inputs\.operation != 'publish' && needs\.mobile-tests\.result == 'skipped'/);
  assert.match(sign, /!cancelled\(\)/);
  assert.match(sign, /environment: phone-ota-sign/);
  assert.match(job(workflow, 'deploy'), /needs: sign/);
  assert.match(job(workflow, 'activate'), /needs: deploy/);
});
test('frozen JS comparisons are explicit opt-in; native end-to-end checks still run', () => {
  const workflow=read('rust.yml'), native=job(workflow,'hosts'), archived=job(workflow,'legacy-reference');
  assert.doesNotMatch(native, /tests\/parity\/run\.mjs/);
  for (const file of ['after-start','outside-agent','once-killed','copilot-runtime']) assert.match(native, new RegExp(`tests/parity/${file}\\.mjs`));
  assert.match(native,/tests\/link\/phone-app\.test\.mjs/);
  assert.match(archived, /github\.event_name == 'workflow_dispatch' && inputs\.legacy_reference/);
  assert.match(archived,/tests\/parity\/run\.mjs/);
  assert.match(job(workflow,'rust'), /shard: \[1, 2\]/);
  assert.match(job(workflow,'rust'), /rust-ci-shards\.mjs/);
});
