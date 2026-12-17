import { setTimeout as delay } from "node:timers/promises";

// Only classify a dedicated interstitial. Ordinary pages can mention security
// checks too. Never interact with a check, retry a navigation or change hosts.
function state(page) {
  if (!page || page.dialog) return;
  const title = String(page.title ?? "").trim();
  if (/^(access denied|request blocked|403 forbidden)\b/i.test(title)) return "denied";
  if (page.elements?.some(el => ["searchbox", "combobox", "textbox"].includes(el.role))) return;
  if (/^(just a moment|security (check|verification)|are you (a )?human|verify (that )?you('re| are) human|attention required)\b/i.test(title) &&
      /security (verification|check)|checking your browser|verify (that )?you('re| are) human|human verification/i.test(String(page.text ?? "").slice(0,1500))) return "verification";
}

export async function pageReadiness(name, result, read, signal, wait = delay) {
  const navigation = name === "browser_open" || name === "browser_navigate" || (name === "browser_batch" && result?.navigated === true);
  if ((!navigation && name !== "browser_snapshot") || !Number.isSafeInteger(result?.tabId) || !result.browser || result.dialog) return result;
  let page = result.snapshot || result;
  let status = state(page);
  if (!status) return result;
  if (navigation && status === "verification" && read) {
    for (const ms of [900, 2100]) {
      await wait(ms, undefined, { signal });
      const next = await read();
      if (next?.tabId !== result.tabId || next.browser !== result.browser) throw new Error("The working tab changed. Read it again before continuing.");
      page = next;
      status = state(next);
      if (status !== "verification" && (status || next.text?.trim() || next.elements?.length || next.dialog)) break;
      status = "verification";
    }
  }
  const out = navigation ? { ...result, title:page.title, url:page.url, ...(result.snapshot && { snapshot:page }) } : result;
  if (!status) return out;
  if (status === "denied") return { ...out, ok:false, access:"denied", note:"The site denied this request. Stop here." };
  return { ...out, ok:false, access:status, needsTakeover:true, takeoverReason:"captcha",
    note:"The site needs human verification. Stop actions on this tab. Ask the person to complete the check here, then read a fresh snapshot." };
}
