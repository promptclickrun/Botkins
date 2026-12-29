// Instrumented builds only. No IPC or observer in the normal app. Check
// consent at both ends. A closing window or lost consent loses the sample.
import type { A2uiSurface, Message, Run } from "./types";
import { localAnswerClock, completedText } from "./shared/answerTiming";

const clock = import.meta.env?.VITE_BOTKINS_TIMING === "1" ? localAnswerClock(() => true, performance) : undefined;
export function startAnswerTiming(id: string) {
  if (!clock) return;
  const start = performance.now();
  void window.botkins
    .telemetryStatus()
    .then((choice) => {
      if (choice?.enabled) clock.start(id, start);
      else clock.clear();
    })
    .catch(() => clock.clear());
}

// Only a static local expansion can be checked here. Media, bound data,
// decisions and external actions need their own readiness signal.
function localExpansion(card: A2uiSurface) {
  if (card.state && card.state !== "open") return false;
  if (card.workflow || card.dispatch || card.hostPlan || card.recipe || card.inlineCatalogs?.length || !Array.isArray(card.components)) return false;
  const toggle = card.components.filter((c) => c.component === "Collapsible");
  if (toggle.length !== 1 || typeof toggle[0].label !== "string" || toggle[0].openPath || toggle[0].defaultOpen) return false;
  const detail = toggle[0].child;
  return (
    card.components.some((c) => c.id === detail && c.component === "Text") &&
    card.components.every(
      (c) =>
        !c["@catalogId"] &&
        (c.component === "Text"
          ? typeof c.text === "string" && c.text.trim().length > 0
          : ["Row", "Card", "Column", "Divider", "Collapsible"].includes(c.component)),
    )
  );
}

function expansionReady(element: HTMLElement, card: A2uiSurface, clip: DOMRect) {
  const sections = element.querySelectorAll<HTMLElement>("section.a2ui-surface");
  if (sections.length !== 1 || sections[0].dataset.cardTitle !== card.surfaceId || sections[0].querySelector('[role="alert"]')) return false;
  const controls = sections[0].querySelectorAll<HTMLButtonElement>("button.a2ui-collapsible-trigger");
  if (
    controls.length !== 1 ||
    controls[0].disabled ||
    controls[0].getAttribute("aria-expanded") !== "false" ||
    !controls[0].checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })
  )
    return false;
  const box = controls[0].getBoundingClientRect();
  if (!box.width || !box.height || box.top < clip.top || box.bottom > clip.bottom || box.left < clip.left || box.right > clip.right) return false;
  const toggle = card.components.find((c) => c.component === "Collapsible");
  if (!toggle || controls[0].innerText.trim() !== toggle.label) return false;
  const visible = sections[0].innerText.replace(/\s+/g, " ");
  return card.components.every(
    (c) => c.component !== "Text" || c.id === toggle.child || visible.includes(String(c.text).trim().replace(/\s+/g, " ")),
  );
}

export function renderedAnswer(chat: string, from: number, messages: readonly Message[], runs: ReadonlyMap<string, Run>) {
  if (!clock?.waiting || document.visibilityState !== "visible") return;
  const ticket = clock.receipt(
    messages,
    (run) => completedText(runs.get(run)),
    (index) => {
      const cards = messages[index].a2uiSurfaces;
      return cards?.length === 1 && localExpansion(cards[0]);
    },
  );
  if (!ticket) return;
  let cancelled = false;
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      if (cancelled || document.visibilityState !== "visible") return;
      const rows = ticket.rows.map((i) => document.getElementById("message-" + chat + "-" + (from + i)));
      const clip = rows[0]?.closest(".messages")?.getBoundingClientRect();
      if (!clip || !clip.height || !clip.width) return;
      let inView = false;
      for (const [index, row] of rows.entries()) {
        if (!row?.matches("article.assistant") || !row.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) || !row.innerText.trim())
          return;
        const card = messages[ticket.rows[index]].a2uiSurfaces?.[0];
        if (card && !expansionReady(row, card, clip)) return;
        const box = row.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return;
        inView ||= box.top < clip.bottom && box.bottom > clip.top && box.left < clip.right && box.right > clip.left;
      }
      if (!inView) return;
      const paintedAt = performance.now();
      void window.botkins
        .telemetryStatus()
        .then((choice) => {
          if (!choice?.enabled) clock.clear();
          else if (!cancelled) clock.painted(ticket, document.visibilityState === "visible", paintedAt);
        })
        .catch(() => clock.clear());
    });
  });
  return () => {
    cancelled = true;
    cancelAnimationFrame(frame);
  };
}
