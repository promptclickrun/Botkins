import { Worker } from 'node:worker_threads';
import { WidgetProofError } from './providers/widget-proof.mjs';
import { checkWidgetInput } from './widget-bindings.mjs';
import { widgetBoxes } from './widget-geometry.mjs';

const families = Object.keys(widgetBoxes);
export const layoutSchema = {
  type: 'object', required: ['small', 'medium', 'large'], additionalProperties: false,
  description: 'One full tree per size. Read home-screen-widget for node fields, binding and sizing rules. No scripts, remote images or markup.',
  properties: Object.fromEntries(families.map(f => [f, { type: 'object', additionalProperties: true, description: `${widgetBoxes[f].join('×')} design points. Supply a root type and its properties.` }])),
};
export const dataSchema = { type: 'object', additionalProperties: true, description: 'Complete JSON readings used by {{key}} bindings. No credentials or private notes.' };

// Bound the number of simultaneous font/raster workers on a host. Compilation
// does not retain images, load external resources or start a browser session.
let active = 0;
const queue = [];
export async function reviewWidget(ws, layout, data, preview) {
  checkWidgetInput(layout, data, families, s => ws.scrubOutput?.(s) ?? s);
  if (queue.length >= 16) throw new Error('Several widget drawings are in progress. Try this design again after they finish.');
  const input = structuredClone({ layout, data, preview });
  if (active >= 2) await new Promise(resolve => queue.push(resolve));
  else active++;
  try {
    const result = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./widget-review-worker.mjs', import.meta.url), { execArgv: [], workerData: input });
      const timer = setTimeout(() => {
        reject(new Error('Widget review took too long. Reduce repeated elements or path detail.'));
        void worker.terminate();
      }, 30_000);
      worker.once('exit', () => clearTimeout(timer));
      worker.once('message', m => {
        if (!m.error) return resolve(m);
        reject(preview && m.images?.length ? new WidgetProofError(m.error, m.images) : new Error(m.error));
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('Widget review stopped before it produced a drawing.')));
    });
    return { ...result, layout: input.layout, data: input.data };
  } finally {
    if (queue.length) queue.shift()();
    else active--;
  }
}
