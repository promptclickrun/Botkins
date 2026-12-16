// Prompts a chat scheduled with /every or /after. Botkins owns the clock (the provider only parses the time).
import { nextTime } from "./panels.mjs";
import { dispatch } from "./routines.mjs";

export function tickChatSchedules(workspace, now = Date.now()) {
  if (workspace.closing) return;
  const expired = [];
  for (const chat of workspace.state.chats) {
    if (workspace.active.has(chat.id)) {
      if (chat.schedules?.some(s => s.proactive && s.enabled !== false && s.nextAt != null && s.nextAt <= now)) {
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
    const due = chat.schedules?.find(
      (s) => s.enabled !== false && s.nextAt != null && s.nextAt <= now,
    );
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
}
