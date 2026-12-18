import { cardAnswer, questionSteps, rememberCheckLabel, stepAnswer, togglePick, type AskQuestion, type AskRequest } from "./askCard";

export type GroupItem = AskRequest & { id: string; kind: "permission" | "question"; preview?: string; detail?: string };
type Selection = { indices: number[]; skipped: boolean };
export type Group = { groupId: string; revision: number; items: GroupItem[]; draft?: Record<string, Selection> };
export type Draft = Record<string, { picked?: string[]; typed?: string; skipped?: boolean }>;
type Decision = { requestId: string; action: string; answers?: Record<string, string>; value?: string };
export function sharedDraft(group: Group, local: Draft): Draft {
  const draft: Draft = {};
  for (const item of group.items) for (const step of groupSteps(item)) {
    const key = JSON.stringify([item.id, step.id]);
    const selection = group.draft?.[key];
    if (selection?.indices.length || selection?.skipped) {
      draft[key] = { picked: selection.indices.map(i => step.options[i].label), skipped: selection.skipped };
    } else if (local[key]?.typed) draft[key] = local[key];
  }
  return draft;
}

export function draftChange(group: Group, item: GroupItem, step: AskQuestion, next: Draft) {
  const field = groupField(item, step, next);
  return { action: "draftGroup" as const, groupId: group.groupId, revision: group.revision, requestId: item.id, stepId: step.id,
    indices: field.picked.map(label => step.options.findIndex(o => o.label === label)), skipped: field.skipped };
}

// Only a live request panel supplies these controls. Surface data cannot grant response authority.
export type GroupBinding = {
  mode: "group";
  group: Group;
  draft: Draft;
  busy: boolean;
  edit: (next: Draft) => void;
  sync: (change: ReturnType<typeof draftChange>, next: Draft) => void;
};

/** A group card's component ID. Request IDs are arbitrary strings, so cards are keyed by position, never by request ID. */
function groupCardId(index: number) {
  return `request_${index}`;
}

/** The exact item a projected card stands for, or nothing. Only the canonical form of an in-range index matches. */
function groupCardItem(group: Group, id: string) {
  const match = /^request_(0|[1-9]\d{0,8})$/.exec(id);
  const index = match ? Number(match[1]) : -1;
  return index >= 0 && index < group.items.length && groupCardId(index) === id ? group.items[index] : undefined;
}

export function bindGroupCard(binding: GroupBinding, id: string, kind: GroupItem["kind"]) {
  const { group, draft, busy, edit, sync } = binding;
  const item = groupCardItem(group, id);
  if (!item || item.kind !== kind) return null;
  const fields = groupSteps(item).map(step => {
    const field = groupField(item, step, draft);
    const select = (next: Draft) => sync(draftChange(group, item, step, next), next);
    return {
      step, picked: field.picked, typed: field.typed, skipped: field.skipped, value: field.value,
      choose: (label: string) => select(field.choose(label)),
      // Clear any shared selection, but keep free text on this device until Send.
      type: (text: string) => (field.picked.length || field.skipped ? select : edit)(field.type(text)),
      skip: () => select(field.skip()),
    };
  });
  return { item, fields, busy };
}
export type BoundGroupCard = NonNullable<ReturnType<typeof bindGroupCard>>;

export function groupReceipt(requestId: string, text: string) {
  const [label, ...lines] = text.split("\n");
  return {
    surfaceId: `receipt-${requestId}`, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [
      { id: "root", component: "Collapsible", label, child: "decisions" },
      { id: "decisions", component: "Column", children: lines.map((_, i) => `line_${i}`) },
      ...lines.map((line, i) => ({ id: `line_${i}`, component: "Text", text: line, variant: "body" })),
    ],
  };
}

export function groupSurface(group: Group) {
  return {
    surfaceId: `requests-${group.groupId}`, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", dataModel: {},
    components: [
      { id: "root", component: "Column", children: group.items.map((_, i) => groupCardId(i)) },
      ...group.items.map((item, i) => item.kind === "permission"
        ? { id: groupCardId(i), component: "ApprovalCard", title: item.title, risk: item.risk, summary: item.summary }
        : { id: groupCardId(i), component: "QuestionCard", questions: questionSteps(item) }),
    ],
  };
}

export function requestSurface(item: GroupItem) {
  const component = item.kind === "permission"
    ? { id: "root", component: "ApprovalCard", title: item.title, risk: item.risk, summary: item.summary }
    : { id: "root", component: "QuestionCard", questions: questionSteps(item) };
  return { surfaceId: `request-${item.id}`, version: "1.0" as const, catalogId: "https://botkins.app/a2ui/catalog/v1.json", components: [component], dataModel: {} };
}

export function groupSteps(item: GroupItem): AskQuestion[] {
  if (item.kind === "question") return questionSteps(item);
  return [{ id: "", prompt: item.title, allowCustom: false, options: [
    { label: "Allow once" }, { label: "Decline" }, ...(item.remember ? [{ label: rememberCheckLabel(item.remember) }] : []),
  ] }];
}

export function groupField(item: GroupItem, step: AskQuestion, draft: Draft) {
  const key = JSON.stringify([item.id, step.id]);
  const { picked = [], typed = "", skipped = false } = draft[key] ?? {};
  return {
    picked, typed, skipped,
    value: stepAnswer(step, picked, typed),
    choose: (label: string) => ({ ...draft, [key]: { picked: togglePick(step, picked, label) } }),
    type: (text: string) => ({ ...draft, [key]: { typed: text } }),
    skip: () => ({ ...draft, [key]: { skipped: !skipped } }),
  };
}

export function groupProgress(group: Group, draft: Draft) {
  const responses: Decision[] = [];
  for (const item of group.items) {
    const steps = groupSteps(item);
    const fields = steps.map(step => groupField(item, step, draft));
    if (fields.some((field, i) => !field.value && !(steps[i].skippable && field.skipped))) continue;
    if (item.kind === "permission") {
      const index = steps[0].options.findIndex(option => option.label === fields[0].value);
      if (index >= 0) responses.push({ requestId: item.id, action: ["approve", "deny", "remember"][index] });
    } else {
      const values = Object.fromEntries(steps.map((step, i) => [step.id, fields[i].value]));
      responses.push({ requestId: item.id, ...cardAnswer(item, values) });
    }
  }
  const complete = responses.length === group.items.length;
  return { complete, responses, label: `${responses.length} of ${group.items.length} answered`,
    submission(submissionId: string) {
      if (!complete) throw new Error("Answer every required request before sending.");
      return { action: "submitGroup" as const, groupId: group.groupId, revision: group.revision, submissionId, responses };
    } };
}
