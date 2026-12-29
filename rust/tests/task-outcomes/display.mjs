// Use exactly the same renderer for every host. Headless Chromium does
// not measure a phone display, native push, or intervention by a person.
import assert from "node:assert/strict";

export async function withDisplay(values, work) {
  const widths = (values.desktop ?? []).map(Number);
  if (!widths.length) return work();
  assert(widths.every((w) => Number.isSafeInteger(w) && w >= 320 && w <= 3840));
  const { startRenderer } = await import("../../../desktop/test/outcome-surface.mjs");
  const renderer = await startRenderer();
  try {
    for (const width of widths) {
      const display = renderer.display({ width, diagnostics: true, debug: values.debug });
      await work({ display, width });
    }
  } finally {
    await renderer.stop();
  }
}

export function delivery(result, diagnostics) {
  const c = result.client;
  const origin = c.visible && !c.openWork && !c.alerts && !c.overflow && c.focus && c.observerSamples === 0 && c.submissions === 1;
  const measured =
    c.samples === 1 && c.receiptUs !== null && c.renderUs !== null && c.complete === result.finals && c.renderUs >= c.receiptUs && c.receiptUs >= 0;
  const receipt = c.arrivalUs > 0 && c.elapsedUs >= c.arrivalUs && c.checkedUs >= c.elapsedUs;
  return { origin, measured, passed: origin && receipt && (diagnostics ? measured : c.samples === 0) };
}

export function checkDisplay(result, screen, original) {
  if (!screen) return {};
  const record = delivery(result, !original);
  assert(record.passed, "incomplete or duplicate display");
  return { width: screen.width, client: result.client };
}
