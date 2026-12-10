// fal's model APIs through its queue: submit, follow the status (its queue position is the
// item's progress), read the result, and cancel when the turn is stopped.
//
// Read 2026-12-09:
//   https://fal.ai/docs/model-apis/model-endpoints/queue.md          (Queue API)
//   https://fal.ai/docs/documentation/model-apis/request-errors.md   (request error types)
//   https://fal.ai/docs/documentation/model-apis/errors.md           (model errors, content_policy_violation)
//   https://fal.ai/models/fal-ai/flux/dev/llms.txt                   (a typical image model's input and output)
// What they say and this follows:
//   - Submit: `POST https://queue.fal.run/<model id>` with `Authorization: Key <key>` and the model's
//     input as JSON. The answer has request_id, response_url, status_url, cancel_url and
//     queue_position. "Use the URLs from the submit response": they name only owner/app.
//   - Status: `GET <status_url>`: { status: IN_QUEUE (queue_position) | IN_PROGRESS | COMPLETED },
//     with `error` and `error_type` on a COMPLETED request that failed.
//   - Result: `GET <response_url>`: the model's output. Image models answer
//     { images: [{ url, width, height, content_type }], has_nsfw_concepts: [bool] }.
//   - Cancel: `PUT <cancel_url>`: 200 removed from the queue, 202 cancellation requested, 400 already done.
//   - Model errors are 422 with `detail: [{ loc, msg, type }]`; a refusal has type
//     `content_policy_violation`. A model with its safety checker on returns flagged pictures black
//     and says so in has_nsfw_concepts: all of them flagged is a refusal here.
//   - Inputs differ by model. Most text-to-image models take prompt, image_size ({ width, height }
//     or a name) and num_images; editing models take image_urls (data: addresses work). Only those
//     are sent; a model that wants others answers 422 with its own words.
// The key is sent only to queue.fal.run: a status or result address on any other host is refused.
// Not verified against the live service.
import { ImageError, PIXEL_SIZES, SOUNDS_REFUSED, WORDS, aspectOr, cleanDetail, dataUrl, download, failure, send } from "./common.mjs";

export const FAL_QUEUE = "https://queue.fal.run";
export const FAL_DEFAULT_MODEL = "fal-ai/flux/dev";
export const FAL_MODELS = ["fal-ai/flux/dev", "fal-ai/flux/schnell", "fal-ai/flux-pro/v1.1"];
/** A fal model id: owner/app, maybe with a path after it. */
export const FAL_MODEL_ID = /^[a-z0-9][\w.-]*\/[\w.-]+(\/[\w.-]+)*$/i;
const QUEUE_LIMIT_MS = 10 * 60_000;

const refusedFal = (json) => Array.isArray(json?.detail) && json.detail.some((d) => d?.type === "content_policy_violation");

/** True for an address on fal's queue host, where the key may go. */
const onQueue = (address) => {
  try {
    const url = new URL(String(address));
    return url.protocol === "https:" && url.host === "queue.fal.run";
  } catch {
    return false;
  }
};

export async function fal(req, { fetch: fetcher, key, signal, timeoutMs, onProgress = () => {}, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), pollMs = 1000, limitMs = QUEUE_LIMIT_MS }) {
  if (!key) throw new ImageError("setup", "Add a fal key in Settings › Advanced › Image generation.");
  const model = req.model || FAL_DEFAULT_MODEL;
  if (!FAL_MODEL_ID.test(model)) throw new ImageError("setup", "A fal model is named like fal-ai/flux/dev.");
  const secrets = [key];
  const auth = { authorization: "Key " + key };
  const [width, height] = PIXEL_SIZES[aspectOr(req.aspect)];
  const input = { prompt: req.prompt, image_size: { width, height }, num_images: req.count, ...(req.inputs?.length && { image_urls: req.inputs.map(dataUrl) }) };
  const submitted = await send(fetcher, FAL_QUEUE + "/" + model, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(input) }, { signal, timeoutMs, secrets });
  if (submitted.status < 200 || submitted.status > 299) throw failure(submitted.status, submitted.json, submitted.text, { secrets, refused: refusedFal, name: "fal" });
  const { status_url: statusUrl, response_url: responseUrl, cancel_url: cancelUrl } = submitted.json ?? {};
  if (!onQueue(statusUrl) || !onQueue(responseUrl)) throw new ImageError("provider", WORDS.provider, "fal's answer named an address off its queue.");
  const cancel = () => (onQueue(cancelUrl) ? fetcher(cancelUrl, { method: "PUT", headers: auth, redirect: "error" }).catch(() => {}) : undefined);
  const started = Date.now();
  let wait = pollMs;
  try {
    for (;;) {
      if (signal?.aborted) throw new ImageError("stopped");
      if (Date.now() - started > limitMs) throw new ImageError("timeout");
      const polled = await send(fetcher, statusUrl, { method: "GET", headers: auth }, { signal, timeoutMs: 30_000, secrets });
      const state = polled.json?.status;
      if (polled.status >= 400 && polled.status !== 202) throw failure(polled.status, polled.json, polled.text, { secrets, refused: refusedFal, name: "fal" });
      if (state === "IN_QUEUE") {
        const ahead = Number(polled.json?.queue_position);
        onProgress(Number.isFinite(ahead) && ahead > 0 ? "In queue · " + ahead + " ahead" : "In queue");
      } else if (state === "IN_PROGRESS") onProgress("Making the image");
      else if (state === "COMPLETED") {
        if (polled.json?.error) {
          const detail = cleanDetail(polled.json.error, secrets);
          const type = String(polled.json.error_type ?? "");
          if (/timeout/.test(type)) throw new ImageError("timeout", WORDS.timeout, detail);
          throw new ImageError(SOUNDS_REFUSED.test(detail) ? "refused" : "provider", SOUNDS_REFUSED.test(detail) ? WORDS.refused : WORDS.provider, detail);
        }
        break;
      }
      await sleep(wait);
      wait = Math.min(wait * 1.5, 3000);
    }
  } catch (error) {
    if (error?.kind === "stopped" || error?.kind === "timeout") await cancel();
    throw error;
  }
  const result = await send(fetcher, responseUrl, { method: "GET", headers: auth }, { signal, timeoutMs, secrets });
  if (result.status < 200 || result.status > 299) throw failure(result.status, result.json, result.text, { secrets, refused: refusedFal, name: "fal" });
  const images = Array.isArray(result.json?.images) ? result.json.images : [];
  const flagged = Array.isArray(result.json?.has_nsfw_concepts) ? result.json.has_nsfw_concepts : [];
  if (images.length && flagged.length === images.length && flagged.every(Boolean)) throw new ImageError("refused", WORDS.refused, "fal's safety checker flagged the picture.");
  const kept = images.filter((image, index) => typeof image?.url === "string" && flagged[index] !== true);
  if (!kept.length) throw new ImageError("invalid", WORDS.invalid, "fal answered with no picture.");
  const out = [];
  for (const image of kept.slice(0, req.count)) out.push({ bytes: await download(fetcher, image.url, { signal, timeoutMs }) });
  return out;
}
