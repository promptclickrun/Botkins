import { isOwnerOnlyChat } from './continuity-guard.mjs';
import { agentOriginOf, turnLive } from './child-work.mjs';
import { isBackgroundTurn } from './background-sync.mjs';
import { defineTool } from './providers/provider.mjs';
import { ROLES, orchestrationRules, resolveDelegation, workTypeField } from './orchestration.mjs';

const text = { type: 'string', maxLength: 160 };
const role = { type: 'string', enum: ROLES };
export const workTypeParameter = { ...text, description: 'Optional work type matching the owner’s delegation rules, for example code or audit.' };
export const overrideParameter = { type: 'boolean', description: 'Only if the person asked for an exception: show them this exact model and effort for one-time approval. Requires model. Never grants approval by itself.' };
const ruleSchema = {
  type: 'object', required: ['id'], additionalProperties: false,
  properties: {
    id: text, enabled: { type: 'boolean' }, provider: { ...text, description: 'Provider instance ID.' },
    model: { ...text, description: 'Exact catalog model ID, without the provider.' },
    family: { ...text, description: 'Model ID prefix at a separator boundary, instead of model.' },
    role, botId: text, workType: workTypeParameter, preferredModel: { ...text, description: 'provider/model' },
    defaultEffort: text, allowedEfforts: { type: 'array', minItems: 1, maxItems: 32, items: text },
  },
};

function privateTurn(ws, chat, run, task) {
  return isOwnerOnlyChat(ws, chat) && !task?.author?.memberId && !task?.also?.length && !run?.inbox &&
    !agentOriginOf(task) && !agentOriginOf(run) && !ws.accessForTurn(chat, task).member;
}
function writable(ws, chat, run, task) {
  return privateTurn(ws, chat, run, task) && !isBackgroundTurn(chat, run) && !run?.taskId && !run?.taskReviewId &&
    !run?.workflowRunId && !run?.widgetId && !run?.reaction && !run?.recovery?.proactiveCheck && !run?.recipeEvent &&
    !chat.taskId && !chat.workflowId && !task?.unattended && !task?.from && !task?.readOnlyWorker && !task?.recovering;
}

// A normal tool call is never proof of intent, even in Approve all. Bind the
// reviewed payload to this active private turn and reject a stale confirmation.
async function review(ws, chat, run, task, title, detail) {
  const live = () => writable(ws, chat, run, task) && turnLive(ws, chat, task) && !task.ended && !task.stopped && !ws.closing;
  if (!live()) throw new Error('Only an active, private owner chat can request this change.');
  const answer = await ws.interactions.request(chat, task, { kind: 'permission', review: true, ownerOnly: true, orchestration: true, title, detail });
  if (!live() || answer.action !== 'approve') throw new Error('The owner declined or the request expired.');
}

export async function confirmDelegation(ws, chat, run, task, selection, description) {
  if (!selection?.model) throw new Error('Name a model for this exception.');
  const choice = `${selection.provider}/${selection.model} (${selection.reasoningEffort ?? 'default effort'})`;
  await review(ws, chat, run, task, 'Override delegation rules for this job?', choice + '\n' + description);
  return true;
}

export function orchestrationTools(ws, chat, run, task, catalog = false) {
  if (!catalog && !privateTurn(ws, chat, run, task)) return [];
  const tools = [defineTool('orchestration_rules', {
    family: 'profile', readOnly: true,
    description: 'Read this computer’s delegation rules. Include a provider/model to preview the effective choice, or search catalog IDs and efforts with query.',
    parameters: { type: 'object', properties: { model: text, role, botId: text, workType: text, query: text }, additionalProperties: false },
    handler: async ({ model, role = 'subagent', botId = chat.botId, workType, query } = {}) => {
      const live = () => privateTurn(ws, chat, run, task) && turnLive(ws, chat, task) && !task.stopped && !task.ended;
      if (!live()) throw new Error('Open a private owner chat to inspect delegation rules.');
      const result = {};
      if (query !== undefined) {
        const search = String(query).toLowerCase();
        result.models = (await ws.models()).filter(m => m.available && m.provider !== 'botkins-router' && m.api !== 'decisions' &&
          `${m.provider}/${m.id} ${m.resolvedModel ?? ''}`.toLowerCase().includes(search)).slice(0, 50)
          .map(({ provider, id, resolvedModel, efforts }) => ({ provider, id, resolvedModel, efforts }));
      }
      if (model) {
        const [provider, ...id] = model.split('/');
        if (!ROLES.includes(role) || !id.length) throw new Error('Use a delegated role and provider/model.');
        result.preview = (await resolveDelegation(ws, { role, botId, workType: workTypeField(workType), selection: { provider, model: id.join('/') }, check: true })).trace;
      }
      if (!live()) throw new Error('This turn ended.');
      return JSON.stringify({ rules: ws.state.settings.orchestrationRules, ...result });
    },
  })];
  if (catalog || writable(ws, chat, run, task)) tools.push(defineTool('orchestration_rule_set', {
    family: 'profile',
    description: 'When the owner asks for a lasting delegation preference in ordinary language, propose one complete rule (replace by id), or remove one by removeId. The owner reviews it before saving. Does not change the main chat.',
    parameters: { type: 'object', properties: { rule: ruleSchema, removeId: text }, additionalProperties: false },
    handler: async ({ rule, removeId }) => {
      if (!!rule === !!removeId) throw new Error('Supply one rule or removeId.');
      const before = ws.state.settings.orchestrationRules;
      const i = before.findIndex(r => r.id === (removeId ?? rule.id));
      if (removeId && i < 0) throw new Error('Unknown rule.');
      const next = [...before];
      if (removeId) next.splice(i, 1);
      else next[i < 0 ? next.length : i] = rule;
      const checked = orchestrationRules(next);
      const detail = JSON.stringify({ before: before[i] ?? null, after: removeId ? null : checked[i < 0 ? next.length - 1 : i] }, null, 2);
      await review(ws, chat, run, task, 'Change delegation rules for all bots on this computer?', detail);
      if (ws.state.settings.orchestrationRules !== before) throw new Error('Rules changed during review. Read them again.');
      ws.setPreferences({ orchestrationRules: checked }, ws.bot(chat.botId));
      return JSON.stringify({ saved: true, rules: ws.state.settings.orchestrationRules });
    },
  }));
  return tools;
}
