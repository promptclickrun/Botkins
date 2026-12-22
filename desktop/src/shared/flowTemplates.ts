// Reusable flows: the starters both apps offer in Marketplace › Flows, in plain words. Each says what
// it does in one sentence and names its steps in the order they run. No React, DOM or native imports.
import { checkStarter } from "./checkStarter.ts";

type FlowNode = {
  id: string;
  kind: "trigger" | "condition" | "agent" | "model" | "approval" | "output";
  triggerKind?: "task" | "github" | "schedule" | "routine";
  label: string;
  position: { x: number; y: number };
  config: Record<string, any>;
};
type FlowGraph = { name: string; description: string; nodes: FlowNode[]; edges: { id: string; from: string; to: string; branch?: string }[] };

/** `setUp` names what the person still has to choose. Such a flow is added paused, so it never runs against a placeholder. */
export type FlowTemplate = {
  id: string;
  name: string;
  description: string;
  flow: string[];
  setUp?: string;
  build: () => FlowGraph;
};
export function flowTemplates(bots: readonly { id: string; name: string }[]): FlowTemplate[] {
  const primary = bots[0];
  const botId = primary?.id ?? "";
  const botName = primary?.name ?? "Bot";
  const aBot = primary?.name ?? "A bot";
  return [
    {
      id: "scheduled-check",
      name: "Scheduled check",
      description: "Check the date each morning. Ask for a brief only on the first of the month. You can change the rule.",
      flow: ["Schedule", "Condition", "Yes: ask a bot"],
      setUp: "the schedule",
      build: () => checkStarter(botId),
    },
    {
      id: "task-review",
      name: "Task review handoff",
      description: `When a task moves to Review, ${botName} looks over the result and tells you in chat.`,
      flow: ["Task moves to Review", `${aBot} looks it over`, "Tells you in chat"],
      build: () => ({
        name: "Task review handoff",
        description: `When a task moves to Review, ${botName} sums it up in chat.`,
        nodes: [
          {
            id: "trig_task",
            kind: "trigger",
            triggerKind: "task",
            label: "Task moves to Review",
            position: { x: 40, y: 120 },
            config: { event: "status_changed", toStatus: "review" },
          },
          {
            id: "cond_has_result",
            kind: "condition",
            label: "Status is review",
            position: { x: 350, y: 120 },
            config: { match: "all", rules: [{ field: "to", op: "equals", value: "review" }] },
          },
          {
            id: "agent_review",
            kind: "agent",
            label: `Ask ${botName} to inspect`,
            position: { x: 660, y: 80 },
            config: {
              botId,
              outputKey: "agent_reply",
              prompt: "Task “{{title}}” (by {{bot}}) moved from {{from}} to {{to}}.\n\nResult:\n{{result}}\n\nSummarize what changed, note any blockers or PR link, and recommend whether to mark Done.",
            },
          },
          {
            id: "out_chat",
            kind: "output",
            label: "Post to chat",
            position: { x: 970, y: 80 },
            config: {
              destination: "chat",
              botId,
              template: "**Ready for review:** {{title}}\n\n{{agent_reply}}",
            },
          },
        ],
        edges: [
          { id: "e1", from: "trig_task", to: "cond_has_result", branch: "default" },
          { id: "e2", from: "cond_has_result", to: "agent_review", branch: "yes" },
          { id: "e3", from: "agent_review", to: "out_chat", branch: "default" },
        ],
      }),
    },
    {
      id: "approval-gate",
      name: "Pull request approval",
      description: "Watches a repository's pull requests, sums up the risk of each, asks you, and posts what you approved to chat.",
      flow: ["Pull request", "Sums up the risk", "Asks you", "Posts to chat"],
      setUp: "the repository to watch",
      build: () => ({
        name: "PR approval gate",
        description: "Sums up each pull request, asks you, and posts the outcome.",
        nodes: [
          {
            id: "trig_gh",
            kind: "trigger",
            triggerKind: "github",
            label: "GitHub PR activity",
            position: { x: 40, y: 120 },
            config: {
              repos: ["owner/repo"],
              repo: "owner/repo",
              events: ["pr.opened", "pr.reviewSubmitted", "pr.checksFailed"],
              notBot: true,
              pollMinutes: 5,
            },
          },
          {
            id: "model_triage",
            kind: "model",
            label: "Summarize PR risk",
            position: { x: 350, y: 120 },
            config: {
              prompt: "PR #{{number}} ({{title}}) by {{author}} in {{repository}} has state {{state}}. Assess risk briefly.",
              outputFields: [
                { name: "risk", type: "string", choices: ["low", "medium", "high"] },
                { name: "summary", type: "string" },
              ],
            },
          },
          {
            id: "approve_ship",
            kind: "approval",
            label: "Approve announcement?",
            position: { x: 660, y: 120 },
            config: { message: "PR #{{number}} ({{title}}) has {{risk}} risk. {{summary}}\n\nPost to chat?", noteField: "note" },
          },
          {
            id: "out_approved",
            kind: "output",
            label: "Post update",
            position: { x: 970, y: 60 },
            config: { destination: "chat", botId, template: "Approved PR #{{number}}: {{title}} ({{url}})\n{{summary}}" },
          },
        ],
        edges: [
          { id: "e1", from: "trig_gh", to: "model_triage", branch: "default" },
          { id: "e2", from: "model_triage", to: "approve_ship", branch: "default" },
          { id: "e3", from: "approve_ship", to: "out_approved", branch: "approved" },
        ],
      }),
    },
    {
      id: "schedule-digest",
      name: "Morning brief",
      description: `Every weekday at 8:30, ${botName} writes a short brief for the day in its chat.`,
      flow: ["Every weekday at 8:30", `${aBot} writes a brief`, "Posts to chat"],
      build: () => ({
        name: "Weekday morning brief",
        description: "Posts a morning brief to chat every weekday at 8:30.",
        nodes: [
          {
            id: "trig_sched",
            kind: "trigger",
            triggerKind: "schedule",
            label: "Weekdays at 8:30 AM",
            position: { x: 40, y: 120 },
            config: { cadence: "weekdays", time: "08:30", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone },
          },
          {
            id: "agent_brief",
            kind: "agent",
            label: `${botName} prepares brief`,
            position: { x: 360, y: 120 },
            config: {
              botId,
              outputKey: "brief",
              prompt: "Today is {{weekday}}, {{local_date}}. Write a sharp 4-bullet focus brief for the day.",
            },
          },
          {
            id: "out_chat",
            kind: "output",
            label: "Post to chat",
            position: { x: 680, y: 120 },
            config: { destination: "chat", botId, template: "**Morning brief, {{local_date}}**\n\n{{brief}}" },
          },
        ],
        edges: [
          { id: "e1", from: "trig_sched", to: "agent_brief", branch: "default" },
          { id: "e2", from: "agent_brief", to: "out_chat", branch: "default" },
        ],
      }),
    },
  ];
}
