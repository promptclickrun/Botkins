// Closed vocabulary for Hill Climber's local, post-turn review. No stored string
// (including tool names, errors or model prose) is ever rendered as an instruction.
import { createHash } from 'node:crypto';
import { readProfile } from './bot-profile-files.mjs';
import { privateBoardItem } from './feed-upkeep.mjs';

const distance = /\b(distance|how far|how long|height|weight|weigh|measure\w*|marathon|miles?|kilomet\w*|feet|yards?|units?|litres?|liters?|grams?|pounds?|temperatures?|forecast|weather)\b/;
const lessons = new Map([
  ['metric', ['units', 'Prefer metric units.', distance]],
  ['imperial', ['units', 'Prefer imperial units.', distance]],
  ['celsius', ['temperature', 'Use Celsius for temperatures.', /\b(temperatures?|forecast|weather|degrees|warm|cold|hot)\b/]],
  ['fahrenheit', ['temperature', 'Use Fahrenheit for temperatures.', /\b(temperatures?|forecast|weather|degrees|warm|cold|hot)\b/]],
  ['24-hour', ['clock', 'Use 24-hour times.', /\b(time|hours?|schedule|meetings?|calendar|agenda|itinerary)\b/]],
  ['12-hour', ['clock', 'Use 12-hour times.', /\b(time|hours?|schedule|meetings?|calendar|agenda|itinerary)\b/]],
  ['bullets', ['format', 'Prefer bullet points.', /./]],
  ['prose', ['format', 'Prefer prose instead of bullet points.', /./]],
  ['short', ['length', 'Prefer concise replies.', /./]],
  ['detailed', ['length', 'Prefer detailed replies.', /./]],
  ['board', ['board', 'For an uncertain board update, check the item ID and status with board_list. Never repeat the write on uncertainty.', /\b(board|ideas?|goals?|feed)\b/]],
  ['task', ['task', 'For an uncertain task update, check the task ID and status with task_list. Never repeat the write on uncertainty.', /\b(tasks?|epics?)\b/]],
  ['profile', ['profile', 'For an uncertain profile change, check the exact file with profile_read. Never repeat the write on uncertainty.', /\b(profile|agents\.md|user\.md|tools\.md)\b/]],
]);
export const slotFor = code => lessons.get(code)?.[0];
export const guidance = code => lessons.get(code)?.[1];
export const matchingSlots = text => new Set([...lessons.values()].filter(([, , pattern]) => pattern.test(text)).map(([slot]) => slot));
export const fingerprint = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Exact clauses only. A quote, conditional, negation or one-time exception
// cannot silently turn into a standing preference by matching a substring.
export function preference(text) {
  const line = text.replace(/[.!]+$/, '').replace(/^(?:no[,!] )?i (?:already )?(?:told|asked) you to /, 'correction: ');
  if (/^(?:no|never use|stop using|don't use|do not use) (?:bullets|bullet points)$/.test(line)) return { code: 'prose', explicit: true };
  // “No X” rejects X. Only treat “No” as a discourse marker before a
  // separate instruction, never as an instruction to adopt the object.
  if (/^no\b/.test(line) && !/^no[,:!] (?:please )?(?:always |i prefer |i want you to |i'd rather |use |give me |write in |reply in |keep )/.test(line)) return null;
  const match = /^(?:(no|correction|actually|wrong|from now on|going forward)[,:!]? )?(?:please )?(?:(always|i prefer|i want you to|i'd rather) )?(?:(?:use|give me|write in|reply in|keep) )?((?:metric|imperial)(?: units)?|celsius|fahrenheit|(?:12|24)[- ]hour(?: time| clock)?|bullet points|bullets|prose|paragraphs|(?:short|brief|concise|detailed) (?:replies|answers|responses)|(?:your )?(?:replies|answers|responses|it) (?:short|brief|concise|detailed))( instead| from now on| going forward)?$/.exec(line);
  if (!match || line === match[3]) return null;
  const [, correction, rule, value, suffix] = match;
  const code = /bullet/.test(value) ? 'bullets' : /prose|paragraphs/.test(value) ? 'prose'
    : /short|brief|concise/.test(value) ? 'short' : /detailed/.test(value) ? 'detailed'
      : value.replace(' hour', '-hour').split(' ')[0];
  return { code, explicit: !!(correction || rule || suffix) };
}

export function validLesson(row, slot) {
  return !!slot && row?.v === 1 && slotFor(row.code) === slot && ['owner', 'repeated', 'verified'].includes(row.reason) &&
    (row.reason === 'verified') === ['board', 'task', 'profile'].includes(slot) &&
    Array.isArray(row.evidence) && row.evidence.length === (row.reason === 'repeated' ? 2 : 1) &&
    row.evidence.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) &&
    Object.keys(row).every(k => ['v', 'code', 'reason', 'evidence'].includes(k));
}

const actions = new Map([['board_update', 'board'], ['task_update', 'task'], ['profile_write', 'profile']]);
function nameOf(step, botId) {
  if (step.agentId || step.background || (step.botId && step.botId !== botId) || (step.source && step.source !== 'botkins')) return;
  return String(step.name).replace(/^(?:mcp__botkins__|botkins[_-])/, '');
}
function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

// The action itself, its display preview and a successful turn are NOT proof.
// Require a later read of the same target, then compare to live host state.
// Never ask a tool for evidence or store targets, arguments or results.
function confirmed(ws, botId, code, args, read) {
  const result = parse(read.output);
  if (!args || !result) return false;
  if (code === 'profile') {
    return typeof args.file === 'string' && typeof args.text === 'string' && !!args.text && parse(read.input)?.file === args.file &&
      Object.keys(args).every(key => key === 'file' || key === 'text') &&
      result.text === args.text && readProfile(ws, botId, args.file) === args.text;
  }
  if (!args.id || !args.status || Object.keys(args).some(key => key !== 'id' && key !== 'status')) return false;
  if (!Array.isArray(result) || !result.some(row => row?.id === args.id && row.status === args.status)) return false;
  if (code === 'board') {
    const item = ws.state.board.find(i => i.id === args.id);
    return item?.botId === botId && item.status === args.status && privateBoardItem(ws, item);
  }
  const task = ws.state.tasks?.find(t => t.id === args.id);
  return task?.botId === botId && task.status === args.status && !task.projectId && !task.parentId &&
    (task.createdByPerson ?? 'owner') === 'owner' && [botId, 'person', 'owner'].includes(task.createdBy) &&
    (!task.assignee || (task.assignee.kind === 'bot' && task.assignee.id === botId));
}

export function outcomes(ws, botId, run) {
  const steps = run.steps ?? [];
  const signals = [];
  const attempts = new Map();
  const failed = new Set();
  for (const step of steps) {
    const name = nameOf(step, botId);
    if (!name) continue;
    const code = actions.get(name);
    if (code) attempts.set(code, attempts.has(code) ? null : step);
    if (step.status === 'Failed') {
      const key = 'tool:' + (code ?? fingerprint(name).slice(0, 16));
      if (!failed.has(key)) signals.push({ kind: 'tool_failure', key });
      failed.add(key);
    }
  }
  if (run.status === 'Needs you') signals.push({ kind: 'error', key: 'turn:failed' });
  if (run.status !== 'Completed' || run.stoppedOpen) return signals;
  for (const [code, write] of attempts) {
    if (!write?.id || !['Done', 'Failed'].includes(write.status) || !Number.isFinite(write.finished)) continue;
    const reader = code === 'profile' ? 'profile_read' : code + '_list';
    const read = steps.findLast(step => nameOf(step, botId) === reader);
    if (!read?.id || read.id === write.id || read.status !== 'Done' || !Number.isFinite(read.started) || !Number.isFinite(read.finished) || steps.indexOf(read) <= steps.indexOf(write) ||
        !(read.started > write.finished && read.finished >= read.started)) continue;
    try {
      if (!confirmed(ws, botId, code, parse(write.input), read)) continue;
    } catch { continue; }
    const kind = write.status === 'Failed' ? 'recovery' : 'tool_success';
    signals.push({ kind, key: `${kind}:${code}`, ...(kind === 'recovery' && { lesson: code }) });
  }
  return signals;
}
