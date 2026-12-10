// The OpenAI Images API (`POST /images/generations` and `/images/edits`), for OpenAI itself and for
// any server that speaks it at a base address: LocalAI, LM Studio-style and vLLM-style gateways,
// xAI, Together, and the like. Azure (azure.mjs) sends its requests through the same functions.
//
// Read 2026-12-09:
//   https://developers.openai.com/api/reference/resources/images/methods/generate.md
//   https://developers.openai.com/api/reference/resources/images/methods/edit.md
//   https://platform.openai.com/docs/guides/image-generation.md
// What they say and this follows:
//   - Generations take JSON { model, prompt, n (1–10), size, output_format, moderation, quality … }.
//     GPT Image models always answer base64 (`data[].b64_json`); `response_format` is only for
//     retired models, so it is never sent. A server that answers `data[].url` is read from there.
//   - Edits take JSON with `images: [{ image_url }]` (a data: address works, up to 16 images).
//     Servers that only know the older form take multipart with `image[]` files (Azure's own docs
//     say so for its deployments path); `editForm: "multipart"` sends that.
//   - Sizes: 1024x1024, 1536x1024 and 1024x1536 always; newer models take WIDTHxHEIGHT in multiples
//     of 16, 655,360 to 8,294,400 pixels, at most 3:1.
//   - A content refusal is `error.code = "moderation_blocked"` (with `error.type =
//     "image_generation_user_error"`); it must not be retried as it is.
//   - Current models: gpt-image-2.6-flare and -sunburst, gpt-image-2.5-*, gpt-image-2, gpt-image-1.5,
//     gpt-image-1-mini; gpt-image-1 was shut down on 2026-10-23.
// Not verified against a running server: LocalAI, LM Studio, vLLM, xAI and Together. They are
// expected to work through this adapter because they document the same route; each differs in
// which fields it takes, so only model, prompt, n and size are sent to them.
import { CLASSIC_SIZES, ImageError, OPENAI_SIZES, SOUNDS_REFUSED, WORDS, aspectOr, cleanDetail, dataUrl, download, failure, fromBase64, send } from "./common.mjs";

export const OPENAI_BASE = "https://api.openai.com/v1";
export const OPENAI_DEFAULT_MODEL = "gpt-image-2.6-flare";
export const OPENAI_MODELS = ["gpt-image-2.6-flare", "gpt-image-2.6-sunburst", "gpt-image-2.5-flare", "gpt-image-2.5-sunburst", "gpt-image-2", "gpt-image-1.5", "gpt-image-1-mini"];

/** OpenAI's and Azure's codes for a content refusal, and plain words where a server has no code. */
export function refusedOpenAI(json, text) {
  const error = json?.error ?? {};
  const code = String(error.code ?? "").toLowerCase();
  if (code === "moderation_blocked" || code === "contentfilter" || code === "content_filter" || code === "content_policy_violation") return true;
  if (error.type === "image_generation_user_error" && /moderat/i.test(String(error.code ?? error.message ?? ""))) return true;
  if (error.innererror?.code === "ResponsibleAIPolicyViolation") return true;
  return !error.code && SOUNDS_REFUSED.test(String(error.message ?? (typeof text === "string" ? text : "")));
}

/** The pictures in an Images API answer, as bytes. */
export async function picturesOf(json, { fetch, signal, timeoutMs, local, secrets, name }) {
  const data = Array.isArray(json?.data) ? json.data : null;
  if (!data?.length) throw new ImageError("invalid", WORDS.invalid, cleanDetail((json?.error?.message ?? "") || name + " answered with no picture.", secrets));
  const out = [];
  for (const entry of data) {
    if (typeof entry?.b64_json === "string" && entry.b64_json) out.push({ bytes: fromBase64(entry.b64_json) });
    else if (typeof entry?.url === "string" && entry.url) out.push({ bytes: await download(fetch, entry.url, { signal, timeoutMs, local }) });
  }
  if (!out.length) throw new ImageError("invalid", WORDS.invalid, name + " answered with no picture.");
  return out;
}

/**
 * Makes `req.count` pictures (or changes `req.inputs`) through an Images API.
 *   req  { prompt, aspect, count, model, inputs: [{ bytes, mime, name }] }
 *   ctx  { fetch, base, headers, name, secrets, signal, timeoutMs, local,
 *          sizes ("openai" | "classic"), extras (fields only OpenAI itself takes), query (added to each address),
 *          editUrl (where edits go, when not `${base}/images/edits`), editForm ("json" | "multipart") }
 */
export async function imagesApi(req, ctx) {
  const { fetch: fetcher, base, headers = {}, name = "The image provider", secrets = [], signal, timeoutMs, local = false, query = "" } = ctx;
  const sizes = ctx.sizes === "openai" ? OPENAI_SIZES : CLASSIC_SIZES;
  const size = sizes[aspectOr(req.aspect)];
  const common = { ...(req.model && { model: req.model }), prompt: req.prompt, n: req.count, size, ...(ctx.extras ?? {}) };
  const editing = Array.isArray(req.inputs) && req.inputs.length > 0;
  let answer;
  if (!editing) {
    answer = await send(fetcher, base + "/images/generations" + query, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(common) }, { signal, timeoutMs, secrets });
  } else if ((ctx.editForm ?? "json") === "json") {
    const body = { ...common, images: req.inputs.map((image) => ({ image_url: dataUrl(image) })) };
    answer = await send(fetcher, (ctx.editUrl ?? base + "/images/edits") + query, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) }, { signal, timeoutMs, secrets });
  } else {
    const form = new FormData();
    for (const [key, value] of Object.entries(common)) form.append(key, String(value));
    const field = req.inputs.length > 1 ? "image[]" : "image";
    req.inputs.forEach((image, index) => form.append(field, new Blob([image.bytes], { type: image.mime }), image.name || "image-" + (index + 1) + "." + (image.mime.split("/")[1] || "png")));
    answer = await send(fetcher, (ctx.editUrl ?? base + "/images/edits") + (ctx.editQuery ?? query), { method: "POST", headers, body: form }, { signal, timeoutMs, secrets });
  }
  if (answer.status < 200 || answer.status > 299) throw failure(answer.status, answer.json, answer.text, { secrets, refused: refusedOpenAI, name });
  return picturesOf(answer.json, { fetch: fetcher, signal, timeoutMs, local, secrets, name });
}

/** OpenAI itself: the newer sizes, PNG out, and the provider's standard moderation. */
export async function openai(req, { fetch, key, signal, timeoutMs }) {
  if (!key) throw new ImageError("setup", "Add an OpenAI key in Settings › Advanced › Image generation.");
  return imagesApi(
    { ...req, model: req.model || OPENAI_DEFAULT_MODEL },
    { fetch, base: OPENAI_BASE, headers: { authorization: "Bearer " + key }, name: "OpenAI", secrets: [key], signal, timeoutMs, sizes: "openai", extras: { output_format: "png" } },
  );
}

/** Any server that speaks the Images API at `base` (with `/v1` or whatever its root is), with a key or, on this computer or the private network, without one. */
export async function compatible(req, { fetch, key, base, signal, timeoutMs, local = false }) {
  if (!base) throw new ImageError("setup", "Add the image server's address in Settings › Advanced › Image generation.");
  if (!req.model) throw new ImageError("setup", "Name the model the image server should use in Settings › Advanced › Image generation.");
  return imagesApi(req, { fetch, base, headers: key ? { authorization: "Bearer " + key } : {}, name: "The image server", secrets: key ? [key] : [], signal, timeoutMs, local, sizes: "classic", editForm: "multipart" });
}
