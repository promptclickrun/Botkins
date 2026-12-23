// "Approve all" means no approval cards. Every card that asks before a bot's own change goes through
// `approval` here, so a new one can't forget the setting. The person's own Approvals instructions are the
// only exception, and the bot follows those by asking. Payments, use_credential and a public recipe
// submission don't come through here: they have their own rules.
import { agentOriginOf } from "./child-work.mjs";

// Never infer this from the raw setting: channel caps and inheritance live in effectiveApproval.
// Member turns and other agents' turns cannot borrow the owner's approval.
export function modeApproves(ws, chat, run, task) {
  return ws.effectiveApproval?.(chat) === "all" && !agentOriginOf(run) && !agentOriginOf(task) &&
    !ws.accessForTurn?.(chat, task)?.member;
}

/** The person's answer to a permission card, or a yes without one when the chat's approvals are set to Approve all. */
export async function approval(ws, chat, task, view) {
  if (modeApproves(ws, chat, task?.run, task)) return { action: "approve", byMode: true };
  return ws.interactions.request(chat, task, view);
}
