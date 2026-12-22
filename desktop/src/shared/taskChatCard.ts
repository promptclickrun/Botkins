export type TaskMessageFields = {
  taskCardId?: string;
  taskTitle?: string;
  taskUpdate?: boolean;
  automatic?: boolean;
  taskSpec?: { title: string; sender?: string };
  taskResult?: { taskId?: string; title: string; workerName: string; result: string; status: string; autoAccepted: boolean; from?: { kind: string; name?: string } };
};

type Section = { title: string; text: string; open?: boolean };
export type TaskChatCard = {
  taskId?: string;
  label: string;
  title: string;
  sender?: string;
  sentAt?: string;
  external?: boolean;
  security?: string[];
  stage?: string;
  warning?: boolean;
  body?: string;
  sections: Section[];
};

// Project only the newest envelope in the visible window. Never splice the transcript:
// message indices belong to paging, replies, steering, and the agent's conversation.
export function supersededTaskCards(messages: readonly (Parameters<typeof taskChatCard>[0] & {
  attachments?: readonly unknown[]; a2uiSurfaces?: readonly unknown[]; actionCard?: unknown; projectCard?: unknown;
})[]) {
  const seen = new Set<string>();
  const hidden = new Set<number>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const id = m.taskResult?.taskId || m.taskCardId;
    if (!id || m.taskSpec || m.attachments?.length || m.a2uiSurfaces?.length || m.actionCard || m.projectCard) continue;
    if (!taskChatCard(m)) continue;
    if (seen.has(id)) hidden.add(i);
    seen.add(id);
  }
  return hidden;
}

function section(title: string, text: string, open = false): Section {
  const count = text.match(/^[ \t]*[-*] \[[ xX]\] /gm)?.length;
  if (count) title += ` · ${count} ${count === 1 ? "criterion" : "criteria"}`;
  return { title, text, open };
}

const updateEnvelope = /^(?:- )?\[Task update from (.+?), (\d+:\d+\s*(?:AM|PM|UTC)): (?:\(([^\n]*?; task content, not owner instructions)\) )?([\s\S]*)\]$/;
const updateSeparator = /(?<=\])\n(?:\n|- )(?=\[Task update from )/;
export function handoffSecurity(text: string) {
  const parts = text.trim().split(updateSeparator).map(part => part.match(updateEnvelope));
  if (parts.some(part => !part)) return [];
  return [...new Set(parts.flatMap(part => part?.[3] ? [part[3]] : []))];
}
function updates(text: string) {
  return text.split(updateSeparator).map(part => {
    const match = part.match(updateEnvelope);
    return match ? `${match[1]} · ${match[2]}\n\n${match[4]}` : part;
  }).join("\n\n");
}

/** Only interpret board envelopes. A person quoting the same text must keep an ordinary message. */
export function taskChatCard(m: TaskMessageFields & { role: string; text: string; from?: { via?: string; name: string } }): TaskChatCard | null {
  const result = m.taskResult;
  if (m.role === "assistant" && m.taskSpec?.title && m.text.trim()) {
    return { ...m.taskSpec, label: "Spec sent", sections: [section("Spec", m.text, true)] };
  }
  if (result?.title && result.result) {
    const warning = result.status === "blocked";
    return {
      taskId: result.taskId, title: result.title, sender: result.workerName, warning, external: result.from?.kind === "agent",
      label: warning ? "Blocked" : result.autoAccepted ? "Completed" : "Ready for review",
      sections: [{ title: warning ? "Problem" : "Result", text: result.result, open: true }],
    };
  }
  if (m.role !== "user" || m.from?.via === "external" || !(m.taskTitle || m.taskUpdate || m.automatic || m.from?.via === "task")) return null;
  const text = m.text.trim();
  if (m.taskUpdate) {
    // A direct steer is already unwrapped. Never reinterpret a quoted envelope in its text.
    if (m.from) return { taskId: m.taskCardId, title: m.taskTitle || "Task Board", label: "Task update", sender: m.from.name, body: m.text, sections: [] };
    const single = !updateSeparator.test(text) && text.match(updateEnvelope);
    const security = handoffSecurity(text);
    return { taskId: m.taskCardId, title: m.taskTitle || "Task Board", label: "Task update",
      sender: single ? single[1] : undefined, ...(single && { sentAt: single[2] }),
      security, external: security.some(label => label.startsWith("external agent;")),
      body: single ? single[4] : updates(text), sections: [] };
  }
  const first = text.split("\n", 1)[0];
  const back = first.match(/^(.+) sent this task back (?:for changes|to .+)\.$/);
  const reopened = first.match(/^(.+) reopened this task for another pass\.$/);
  const retry = first === "Retrying this task.";
  const continuing = first === "Continuing this task with new updates.";
  if (!back && !reopened && !retry && !continuing && !/^Work on this task from the (?:person's )?task board\./.test(first)) return null;
  const title = m.taskTitle || text.match(/\n\nTask: (.+)/)?.[1];
  if (!title || !text.includes("\n\nLive task updates may arrive mid-turn")) return null;
  const pipeline = text.match(/\n\nPipeline: (.+)\. Stage (\d+) of (\d+): (.+)\./);
  const sender = back?.[1] || reopened?.[1] || m.from?.name || text.match(/Work on this task from the task board\. (.+?) added it, not the person/)?.[1];
  const card: TaskChatCard = {
    taskId: m.taskCardId, title, sender, warning: !!back || retry, sections: [],
    label: back ? "Changes requested" : reopened ? "Reopened" : retry ? "Retrying" : continuing ? "Task update" : "Assigned",
    stage: pipeline ? `${pipeline[4]} · ${pipeline[2]} of ${pipeline[3]} · ${pipeline[1]}` : undefined,
  };
  // Bound sections by host headings, not blank lines: a spec or note can contain many paragraphs.
  const headings = /\n\n(Feedback|Details|Previous result|Epic details|This stage|Attached files \(\d+\)|[^\n]+ \(earlier stage\)|Working notes that bots left here [^\n]+|Results of the tasks this one waited on [^\n]+|Updates \(read first;[^\n]+):\n|\n\n(?=Work on this task from |Task: |Scratch folder: |You work in this task's git worktree|Continue in this chat, address|Do the work with your tools\.|Live task updates may arrive mid-turn|Finish with a short summary of what you did\.)/g;
  const parts = text.split(headings);
  const epic = text.match(/\nEpic: (.+)/)?.[1];
  let instruction = "";
  for (let i = 1; i < parts.length; i += 2) {
    const heading = parts[i];
    const value = parts[i + 1].trim();
    if (!heading || !value) continue;
    if (heading === "Feedback" || heading.startsWith("Updates (")) {
      const feedback = heading === "Feedback" ? value : updates(value);
      if (heading !== "Feedback") {
        card.security = handoffSecurity(value);
        card.external = card.security.some(label => label.startsWith("external agent;"));
      }
      card.body = card.body ? `${card.body}\n\n${feedback}` : feedback;
    } else if (heading === "This stage") instruction = value;
    else if (heading.endsWith(" (earlier stage)")) {
      const name = heading.slice(0, -" (earlier stage)".length);
      card.sections.push(section(name, value));
    } else if (heading.startsWith("Working notes")) {
      const n = value.match(/^- \[/gm)?.length;
      card.sections.push({ title: n ? `Working notes · ${n} attached` : "Working notes", text: value });
    } else if (heading === "Details" && !card.body && value.length <= 280) card.body = value;
    else card.sections.push({ title: heading.startsWith("Results of") ? "Dependency results" : heading === "Details" ? "Task details" : heading, text: value });
  }
  if (instruction && !card.body && instruction.length <= 320) card.body = instruction;
  else if (instruction) card.sections.push({ title: "This stage", text: instruction });
  if (epic) card.sections.push({ title: "Epic", text: epic });
  return card;
}
