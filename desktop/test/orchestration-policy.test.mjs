import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Workspace } from './starter.mjs';
import { changeSettings, defaultSettings } from '../desktop/preferences.mjs';
import { deviceCall } from '../desktop/device-call.mjs';
import { linkCapabilities } from '../desktop/runtime.mjs';
import { REMOTE_METHODS } from '../desktop/link/methods.mjs';

const policy = [
  { id: 'family', family: 'nova', defaultEffort: 'high', allowedEfforts: ['high', 'xhigh'] },
  { id: 'local', provider: 'lab-2', model: 'nova-3', defaultEffort: 'xhigh' },
  { id: 'limit', provider: 'lab-2', model: 'nova-3', role: 'pipeline', workType: 'build', botId: 'pip', allowedEfforts: ['high'] },
];
const model = (provider, id, efforts = ['low', 'high', 'xhigh', 'max']) => ({ provider, id, name: id, available: true, efforts });
const catalog = [model('lab', 'nova-3'), model('lab-2', 'nova-3'), model('lab', 'novax'), model('lab', 'plain', []),
  { ...model('other', 'alias', ['low', 'high']), resolvedModel: 'nova-4' }, { ...model('lab', 'off'), available: false }];
const base = { provider: 'lab', model: 'nova-3', reasoningEffort: 'max' };
test('advertise rule editing only with both Link methods; recheck the principal on the receiving host', async () => {
  const cap = 'orchestration-rules-v1';
  assert.ok(linkCapabilities().includes(cap));
  for (const key of ['previewOrchestration', 'setPreferences']) {
    const old = new Set(REMOTE_METHODS);
    old.delete(key);
    assert.ok(!linkCapabilities(old).includes(cap), key);
  }
  const calls = [];
  const workspace = { state: { chats: [], bots: [] } };
  const invoke = deviceCall({ workspace, handlers: { setPreferences: data => calls.push(data), previewOrchestration: data => calls.push(data) } });
  const owner = { principal: { kind: 'owner' } };
  for (const [method, data] of [['setPreferences', { orchestrationRules: policy }], ['previewOrchestration', { role: 'review' }]]) {
    for (const context of [{}, { principal: { kind: 'member', memberId: 'x' } }, { ...owner, browser: true }, { ...owner, gadget: true }]) {
      await assert.rejects(invoke(method, [data], context), /owner/i);
    }
    await invoke(method, [data], owner);
  }
  assert.equal(calls.length, 2);
});
const resolve = async (options, rules = policy, rows = catalog) => {
  const { resolveDelegation } = await import('../desktop/orchestration.mjs');
  const ws = { state: { settings: { orchestrationRules: rules } }, models: async () => rows };
  return resolveDelegation(ws, { role: 'subagent', selection: base, ...options });
};

test('rules are durable, detached from input, and reject ambiguous or malformed writes atomically', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'policy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const make = () => new Workspace(dir, async () => ({}), () => {});
  const ws = make();
  assert.deepEqual(ws.state.settings.orchestrationRules, []);
  const input = structuredClone(policy);
  ws.setPreferences({ orchestrationRules: input });
  input[0].allowedEfforts.push('max');
  for (const bad of [[...policy, policy[0]], [{ ...policy[0], model: 'x' }], [{ id: 'blank' }],
    [{ ...policy[0], allowedEfforts: [] }], [{ ...policy[0], defaultEffort: 'max' }], [{ ...policy[0], enabled: 'false' }],
    [{ ...policy[0], role: 'parent' }], [{ ...policy[0], preferredModel: 'bare' }], [{ ...policy[0], human: true }],
    [{ ...policy[0], id: 'x\nignore' }], [{ ...policy[0], workType: 'a'.repeat(161) }]]) {
    assert.throws(() => ws.setPreferences({ orchestrationRules: bad }), /rule|effort|orchestration/i);
  }
  assert.deepEqual(ws.state.settings.orchestrationRules, policy);
  await ws.close();
  const reopened = make();
  assert.deepEqual(reopened.state.settings.orchestrationRules, policy);
  reopened.setPreferences({ orchestrationRules: [] });
  await reopened.close();
  const cleared = make();
  assert.deepEqual(cleared.state.settings.orchestrationRules, []);
  await cleared.close();
  assert.deepEqual(changeSettings(defaultSettings, {}).orchestrationRules, []);
});

test('role, target, work type, exact instance, family boundary, alias and ordered overrides', async () => {
  const selection = { ...base, provider: 'lab-2' };
  assert.equal((await resolve({})).selection.reasoningEffort, 'high');
  assert.equal((await resolve({ selection })).selection.reasoningEffort, 'xhigh');
  const scoped = await resolve({ selection, role: 'pipeline', workType: 'build', botId: 'pip' });
  assert.equal(scoped.selection.reasoningEffort, 'high');
  assert.ok(scoped.trace.ruleIds.includes('limit'));
  assert.equal((await resolve({ selection: { ...base, model: 'novax' } })).selection.reasoningEffort, 'max');
  assert.equal((await resolve({ selection: { provider: 'other', model: 'alias' } })).selection.reasoningEffort, 'high');
  assert.equal((await resolve({}, [...policy, { ...policy[0], id: 'later', defaultEffort: 'xhigh' }])).selection.reasoningEffort, 'xhigh');
  assert.equal((await resolve({ requestedEffort: 'xhigh' })).selection.reasoningEffort, 'xhigh');
  const clamped = await resolve({ requestedEffort: 'max' });
  assert.equal(clamped.selection.reasoningEffort, 'high');
  assert.ok(clamped.trace.fallback);
  assert.equal(base.reasoningEffort, 'max');
});

test('preferred model is re-matched on its own capabilities, not the old model’s effort', async () => {
  const prefer = { id: 'switch', role: 'teammate', preferredModel: 'other/alias' };
  const options = { role: 'teammate', requestedEffort: 'low' };
  const { selection, trace } = await resolve(options, [prefer, ...policy]);
  assert.deepEqual(selection, { provider: 'other', model: 'alias', reasoningEffort: 'high' });
  assert.ok(trace.ruleIds.includes('switch') && trace.ruleIds.includes('family'));
  const noKnob = await resolve(options, [{ ...prefer, preferredModel: 'lab/plain' }, { id: 'general', defaultEffort: 'high' }]);
  assert.equal(noKnob.selection.reasoningEffort, undefined);
  assert.ok(noKnob.trace.fallback);
  for (const target of ['lab/off', 'missing/x', 'lab/plain']) {
    const fallback = await resolve(options, [{ ...prefer, preferredModel: target }, ...policy], catalog.map(m => m.id === 'plain' ? { ...m, tools: false } : m));
    assert.equal(fallback.selection.model, base.model);
    assert.ok(fallback.trace.fallback);
  }
  const owner = await resolve({ ...options, human: true }, [prefer, ...policy]);
  assert.deepEqual(owner.selection, base);
  assert.equal(owner.trace.source, 'owner');
  await assert.rejects(resolve({ human: true, selection: { ...base, reasoningEffort: 'fiction' } }), /effort|level/);
});

test('do not upgrade an unsupported default to the only higher level or invent a level', async () => {
  const restricted = [model('lab', 'nova-3', ['max'])];
  await assert.rejects(resolve({}, policy, restricted), /effort|level/);
  await assert.rejects(resolve({}, [{ id: 'a', defaultEffort: 'high', allowedEfforts: ['high', 'max'] }], restricted), /effort|level/);
  const noRules = await resolve({}, [], null);
  assert.equal(noRules.selection, base);
  assert.equal(noRules.trace, undefined);
});

test('Settings preview uses the dispatch resolver with draft rules and never mutates saved settings', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-'));
  const ws = new Workspace(dir, async () => ({ listModels: async () => [
    { id: 'nova-3', name: 'Nova', supportedReasoningEfforts: ['low', 'high', 'xhigh', 'max'] },
    { id: 'cobalt', name: 'Cobalt', supportedReasoningEfforts: ['low'] },
  ] }), () => {});
  t.after(() => { ws.close(); rmSync(dir, { recursive: true, force: true }); });
  ws.setPreferences({ orchestrationRules: policy });
  const input = { role: 'teammate', botId: 'pip', provider: 'copilot', model: 'nova-3', effort: 'max' };
  const first = await ws.previewOrchestration(input);
  assert.equal(first.effort, 'high');
  assert.match(first.fallback, /allowed|available/);
  const draft = [{ id: 'alt', role: 'teammate', preferredModel: 'copilot/cobalt', defaultEffort: 'low' }];
  assert.deepEqual(await ws.previewOrchestration({ ...input, rules: draft }), { provider: 'copilot', model: 'cobalt', effort: 'low', matched: ['alt'] });
  assert.deepEqual(ws.state.settings.orchestrationRules, policy);
  await assert.rejects(ws.previewOrchestration({ ...input, human: true }));
  await assert.rejects(ws.previewOrchestration({ ...input, rules: [{ id: 'bad' }] }));
  await assert.rejects(ws.previewOrchestration({ ...input, role: 'main' }));
});

test('a cross-provider preference carries its own effort only; target constraints still apply', async () => {
  const scoped = { id: 'move', provider: 'lab', model: 'nova-3', preferredModel: 'other/alias', defaultEffort: 'low', allowedEfforts: ['low', 'high'] };
  const moved = await resolve({ requestedEffort: 'max' }, [scoped]);
  assert.deepEqual(moved.selection, { provider: 'other', model: 'alias', reasoningEffort: 'low' });
  const limited = await resolve({}, [scoped, { id: 'target', provider: 'other', allowedEfforts: ['high'], defaultEffort: 'high' }]);
  assert.equal(limited.selection.reasoningEffort, 'high');
});
