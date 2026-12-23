import { AppState } from 'react-native';
import { create } from 'zustand';
import type { AIChoice } from '../../../desktop/src/shared/aiConsent';
import { keep, readKept } from './keep';

// One durable choice on this phone, asked at the first launch (src/features/consent). Neither model
// selection nor a change of computer, agent or feature invalidates it. Device and capture grants
// are separate. Nothing here ever asks: sending, voice and screen sharing only read the choice.
const key = 'phone.aiDisclosures.v1';

/**
 * `reading` until the keychain answered, `unset` when nothing is saved (or only what 0.17.87 kept:
 * approvals of single routes, which don't cover everything the choice does), `unreadable` when the
 * keychain can't be read: nothing is sent then, and nobody is asked a second time.
 */
export type AIStatus = AIChoice | 'unset' | 'reading' | 'unreadable';
export const useAIChoice = create<{ status: AIStatus }>(() => ({ status: 'reading' }));
const status = () => useAIChoice.getState().status;

let generation = 0;
let reading: Promise<void> | undefined;
let writes: Promise<void> = Promise.resolve();
const listeners = new Set<() => void>();

/** Called whenever the choice is another one than before. */
export function onAIChoiceChange(listener: () => void) {
  return useAIChoice.subscribe((now, before) => { if (now.status !== before.status) listener(); });
}

export function onWithdrawal(stop: () => void) {
  listeners.add(stop);
  return () => { listeners.delete(stop); };
}

function save(value: AIChoice) {
  const write = writes.then(() => keep(key, JSON.stringify({ v: 2, app: value })));
  writes = write.catch(() => {});
  return write;
}

function parse(raw: string | null): AIStatus {
  try {
    const saved = JSON.parse(raw ?? 'null');
    if (saved?.v === 2 && (saved.app === 'allow' || saved.app === 'deny')) return saved.app;
  } catch { /* Not a choice anyone made here. */ }
  return 'unset';
}

/** Reads the saved choice, once. A keychain that is locked is read again by the next caller. */
export function loadAIChoice(): Promise<void> {
  if (status() !== 'reading' && status() !== 'unreadable') return Promise.resolve();
  return reading ??= (async () => {
    const current = generation;
    for (let failed = 0; ; ) {
      try {
        const next = parse(await readKept(key));
        if (generation === current) useAIChoice.setState({ status: next });
        return;
      } catch {
        if (generation !== current) return;
        // Woken in the background before the first unlock: the next foreground reads it.
        if (AppState.currentState !== 'active') return;
        if (++failed >= 3) return useAIChoice.setState({ status: 'unreadable' });
        await new Promise(resolve => setTimeout(resolve, 300));
      }
    }
  })().finally(() => { reading = undefined; });
}

/** The person's answer. Rejects when it couldn't be saved, and then nothing is allowed. */
export async function chooseAI(choice: AIChoice) {
  if (choice === 'deny') return withdrawAI();
  const current = ++generation;
  await save('allow');
  // A Don't allow given meanwhile stands.
  if (generation === current) useAIChoice.setState({ status: 'allow' });
}

/** Turns sharing off at once, whatever the save does: what is live ends first. */
export async function withdrawAI() {
  generation++;
  const before = status();
  // Not answered before: the choice counts once it is saved, so a failed save asks again.
  const first = before === 'unset' || before === 'reading';
  if (!first) useAIChoice.setState({ status: 'deny' });
  const current = generation;
  const write = save('deny');
  for (const stop of [...listeners]) stop();
  await write;
  if (first && generation === current) useAIChoice.setState({ status: 'deny' });
}

/** The saved choice, or nothing while there is none. */
export async function appChoice(): Promise<AIChoice | undefined> {
  await loadAIChoice();
  const now = status();
  return now === 'allow' || now === 'deny' ? now : undefined;
}

/** Whether something may be sent to an AI provider now. Never asks. */
export const aiAllowed = () => status() === 'allow';
export async function authorizeAI(): Promise<boolean> {
  if (!aiAllowed()) await loadAIChoice();
  return aiAllowed();
}
