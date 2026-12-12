// Use event time, never the last edit of a chat or a task. A local day can be 23 or 25 hours.
export function inboxDay(now: number) {
  const start = new Date(now).setHours(0, 0, 0, 0);
  const end = new Date(now).setHours(24, 0, 0, 0);
  return { start, end, includes: (time: number) => Number.isFinite(time) && time >= start && time < end };
}

// Child jobs and delegated work report back to the parent instead of filling the person's recap.
export function inboxTaskResult(task: { kind?: string; status: string; parentId?: string; createdChatId?: string }) {
  return task.status === "done" && task.kind !== "epic" && !task.parentId && !task.createdChatId;
}
