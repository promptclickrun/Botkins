// Only a positive verification signal can reserve the native tab. Showing
// Screen or taking control is the owner's choice, never a recovery step.
import { randomUUID } from 'node:crypto';
import { turnLive } from "../child-work.mjs";
import { checkoutHandoffHelp, isCheckoutHandoffReason } from "./checkout-help.mjs";

const BLOCKED_STATUSES = new Set(["submitting", "submitted", "ordered", "uncertain", "filled", "pending_otp"]);
const NEXT_STEP = 'Stop automation on this checkout tab. Do not retry payment or submit. For an abandoned offer, use payment_cancel with handoff.id as the handle. Take a fresh browser_snapshot of this tab after release.';

function isPrivateOwnerTurn(ws, { bot, chat, run, task }) {
  if (!bot?.id || !chat?.id || !run?.id || !task) return false;
  if (task.stopped || task.ended || ws.closing || !turnLive(ws, chat, task)) return false;
  if (chat.helper || chat.subagent || chat.channel || chat.temporary || chat.routerDraft || chat.hostDispatch ||
      run.panelId || run.scheduleId != null || run.routineId || run.taskId || run.workflowRunId || run.workflowId ||
      run.reaction || run.proactive || run.unattended || run.recovery?.proactiveCheck ||
      task.unattended || task.subagent || task.childId || task.author?.memberId) return false;
  try {
    const access = ws.accessForTurn?.(chat, task);
    const people = ws.peopleOf?.(chat.id) ?? ws.chatPeople?.(chat.id);
    return Boolean(access && !access.member && !access.agent && Array.isArray(people?.invited) && people.invited.length === 0);
  } catch {
    return false;
  }
}

function isSidepaneAllowed(ws, { bot, chat, run, task }) {
  if (typeof ws.policyFor !== "function") return true;
  try {
    const decision = ws.policyFor(bot, chat, run, task, "side_pane_show", { family: "sidepane" });
    return decision === "always" || decision === "deferred";
  } catch {
    return false;
  }
}

function isDispatchedOrLocked(state) {
  if (state.dispatched || state.submitted || state.applied || state.secretTabProtected || state.orderId) return true;
  if (BLOCKED_STATUSES.has(state.status)) return true;
  try {
    if (state.journal?.dispatched?.() === true) return true;
  } catch {
    return true;
  }
  return false;
}

function isNativeTabReady(working, tabId) {
  if (working.active && working.context?.getStore?.() === working.active) return false;
  if (working.paused && (working.source?.browser !== "native" || working.source?.tabId !== tabId)) return false;
  if (working.viewer && (working.viewer.source?.browser !== "native" || working.viewer.source?.tabId !== tabId)) return false;
  const engine = working.engine;
  if (engine) {
    if (!engine.cdp || engine.cdp.closed) return false;
    const tab = engine.tabsById?.get(tabId);
    if (!tab || !tab.sessionId) return false;
    if (engine.tabIdByTarget instanceof Map && engine.tabIdByTarget.get(tab.targetId) !== tabId) return false;
    if (engine.payments?.busy || engine.payments?.locked) return false;
    if (tab.secretLock?.hasVisibleSecret) return false;
    return true;
  }
  if (working.source?.browser === "native" && working.source?.tabId === tabId &&
      typeof working.source.page?.live === "function" && !working.source.page.live()) return false;
  return true;
}

function checkPage(source) {
  if (typeof source?.page?.check === "function") {
    source.page.check();
    return;
  }
  if (typeof source?.page?.live === "function" && !source.page.live()) {
    throw new Error("tab_closed");
  }
}

/**
 * Reserves the tab for merchant or bank verification without opening a viewer.
 * A new instruction in this chat or cancellation can withdraw the offer.
 * It grants no input or payment authority.
 */
export async function offerCheckoutHandoff(ws, state, reason) {
  if (!ws || typeof ws !== "object" || !state || typeof state !== "object") return null;
  if (!isCheckoutHandoffReason(reason)) return null;
  if (state.acp || state.browserDeviceId !== "native") return null;
  const tabId = state.tabId;
  if (!Number.isSafeInteger(tabId) || tabId < 1) return null;
  if (isDispatchedOrLocked(state)) return null;
  if (!isPrivateOwnerTurn(ws, state)) return null;
  if (ws.canControlBrowser?.() !== true) return null;
  if (!isSidepaneAllowed(ws, state)) return null;

  const working = ws.workingTab;
  if (typeof working?.target !== "function" || typeof working?.pause !== "function") return null;
  if (!isNativeTabReady(working, tabId)) return null;

  const { bot, chat } = state;
  const existing = working.checkout;
  if (working.paused && (!existing || existing.chatId !== chat.id || existing.botId !== bot.id ||
      existing.forkId !== chat.activeFork || existing.controlled || existing.releasing)) return null;
  const offer = existing ?? { id: `handoff_${randomUUID()}`, chatId: chat.id, botId: bot.id, forkId: chat.activeFork, tabId };
  let offered = false;
  try {
    working.target("native", tabId);
    if (working.source?.browser !== "native" || working.source?.tabId !== tabId) return null;
    checkPage(working.source);
    const paused = await working.pause({ browser: "native", tabId, checkout: offer });
    if (!paused || paused.tabId !== tabId) return null;
    if (offer.releasing || (working.engine && working.checkout !== offer)) return null;
    if (!isPrivateOwnerTurn(ws, state) || ws.canControlBrowser?.() !== true) return null;
    checkPage(working.source);

    const instructions = checkoutHandoffHelp(reason);
    if (!instructions) return null;

    offered = true;
    return {
      id: offer.id,
      kind: "screen_tab",
      sameTab: true,
      browser: "native",
      tabId,
      reason,
      paused: true,
      opened: false,
      instructions,
      next: NEXT_STEP,
    };
  } catch {
    return null;
  } finally {
    if (!offered && !existing) await working.releaseCheckout?.(offer.id);
  }
}
