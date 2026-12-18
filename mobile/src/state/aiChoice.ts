import { Alert, AppState, Platform } from 'react-native';
import { keep, readKept } from './keep';

// One durable choice on this iPhone. Neither model selection nor a change of
// computer, agent or feature invalidates it. Device and capture grants are separate.
const key = 'phone.aiDisclosures.v1';
type Scope = 'voice' | 'screen' | 'chat';
type Decision = 'allow' | 'deny';
let generation = 0;
let decision: Decision | undefined;
let legacy: unknown[] | undefined;
let pending: Promise<boolean> | undefined;
let writes: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();
const choiceListeners = new Set<() => void>();
export function onAIChoiceChange(listener: () => void) {
  choiceListeners.add(listener);
  return () => { choiceListeners.delete(listener); };
}

export function onWithdrawal(stop: () => void) {
  listeners.add(stop);
  return () => { listeners.delete(stop); };
}

function save(value: Decision) {
  const write = writes.then(() => keep(key, JSON.stringify({ v: 2, app: value })));
  writes = write.catch(() => {});
  return write;
}

export async function withdrawAI() {
  generation++;
  decision = 'deny';
  legacy = undefined;
  const write = save('deny');
  for (const stop of listeners) stop();
  for (const changed of choiceListeners) changed();
  await write;
}

function ask() {
  if (pending) return pending;
  if (AppState.currentState !== 'active') return Promise.resolve(false);
  const current = generation;
  pending = new Promise<boolean>(resolve => Alert.alert(
    'Allow AI sharing in Botkins?',
    'To answer you, the AI providers you choose can receive your messages, selected files, tool results, voice and shared screen. This applies across models and paired computers. Change it in Device Access.',
    [
      { text: 'Don’t allow', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Allow', onPress: () => resolve(true) },
    ], { cancelable: true, onDismiss: () => resolve(false) },
  )).then(async yes => {
    if (current !== generation || AppState.currentState !== 'active') return false;
    const next = yes ? 'allow' : 'deny';
    await save(next);
    if (current !== generation) return false;
    decision = next;
    legacy = undefined;
    for (const changed of choiceListeners) changed();
    return yes;
  }).finally(() => { pending = undefined; });
  return pending;
}

// 0.17.87 stored explicitly approved, route-specific tuples. Keep those
// approvals without silently extending them to unrelated services or inputs.
function previouslyAllowed(saved: unknown[], host: string, recipient: string, scope: Scope) {
  return saved.some(item => {
    if (typeof item !== 'string') return false;
    try {
      const row = JSON.parse(item);
      if (!Array.isArray(row) || row.length !== 3 || row[0] !== host || row[2] !== scope || typeof row[1] !== 'string') return false;
      if (row[1] === recipient) return true;
      if (scope === 'voice') return false;
      const [before, model, ...source] = row[1].split(' / ');
      const [after, nextModel, ...nextSource] = recipient.split(' / ');
      return !!model && !!nextModel && !!before && before === after && source.join(' / ') === nextSource.join(' / ');
    } catch { return false; }
  });
}

export async function appChoice(): Promise<Decision | undefined> {
  if (decision || legacy) return decision;
  const current = generation;
  const raw = await readKept(key);
  if (generation !== current || decision) return decision;
  const saved = JSON.parse(raw ?? '[]');
  if (Array.isArray(saved)) legacy = saved;
  else if (saved?.v === 2 && (saved.app === 'allow' || saved.app === 'deny')) decision = saved.app;
  else throw new Error('Unrecognized AI sharing preference.');
  return decision;
}

export async function enableAI() {
  return ask();
}

export async function authorizeAI(host: string, recipient: string, scope: Scope) {
  if (Platform.OS !== 'ios') return true;
  if (!host || !recipient) return false;
  const current = generation;
  try {
    const value = await appChoice();
    if (current !== generation) return false;
    if (value) return value === 'allow';
    if (pending) return await pending;
    if (legacy && previouslyAllowed(legacy, host, recipient, scope)) return true;
    return await ask();
  } catch { return false; }
}
