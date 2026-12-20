// Prompts a chat scheduled with /every or /after. Botkins owns the clock (the provider only parses the time).
import { nextTime } from "./panels.mjs";
import { dispatch } from "./routines.mjs";

const dueAt = (entry, now) => entry.enabled !== false && entry.nextAt != null && entry.nextAt <= now;

export function tickChatSchedules(workspace, now = Date.now()) {
  if (workspace.closing) return;
  const expired = [];
  for (const chat of workspace.state.chats) {
    if (workspace.active.has(chat.id)) {
      if (chat.schedules?.some(s => s.proactive && dueAt(s, now))) {
        workspace.proactive?.skipWake(chat.botId, chat.createdBy ?? "owner", "scheduled", now, "busy");
      }
      continue;
    }
    // Sweep finished one-time routines whose post-run self-destruct window elapsed (e.g. across a restart).
    if (
      chat.schedules?.some(
        (s) => s.routine && s.deleteAfterRun === true && !s.recurring && s.nextAt == null && s.deleteAfterRunAt != null && s.deleteAfterRunAt <= now,
      )
    ) {
      expired.push(chat.id);
      continue;
    }
    // Paused entries and finished one-time routines (nextAt null) never run.
    const due = chat.schedules?.find(s => dueAt(s, now));
    if (!due) continue;
    if (due.recurring)
      due.nextAt = due.cron
        ? nextTime(due.cron, due.timezone, now)
        : due.nextAt +
          (1 + Math.floor((now - due.nextAt) / due.intervalMs)) *
            due.intervalMs;
    else if (due.routine) {
      // A finished one-time routine stays listed under Finished with its runs.
      due.nextAt = null;
      due.finishedAt = now;
    } else chat.schedules = chat.schedules.filter((s) => s.id !== due.id);
    if (due.proactive) workspace.proactive?.scheduleOpening(chat.botId, due, now);
    // send writes schedule advancement and its Work row together before starting any async work.
    try {
      dispatch(workspace, chat, due, "scheduled").catch((error) =>
        console.error("Chat schedule:", error.message),
      );
    } catch (error) {
      console.error("Chat schedule:", error.message);
    }
  }
  for (const chatId of expired) {
    workspace.panels?.routines?.remove(chatId).catch((error) => {
      if (!/Unknown (chat|routine)/.test(String(error?.message ?? ""))) console.error("Routine self-destruct:", error.message);
    });
  }
  // Private one-shots use the same clock and resume path, but never put source
  // references in chat.schedules. Their nextAt advances with the checked matter.
  const jobs = workspace.followUpJobs;
  if (jobs) {
    const failed = () => console.error("Private follow-up schedule could not be saved or read.");
    try {
      const pending = [];
      for (const entry of jobs.schedules()) {
        if (dueAt(entry, now)) pending.push(jobs.dispatch(workspace, entry, now).catch(failed));
      }
      if (pending.length) return Promise.all(pending);
    } catch { failed(); }
  }
}
