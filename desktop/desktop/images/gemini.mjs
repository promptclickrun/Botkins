// Google Gemini's image models (the "Nano Banana" family) through the Gemini API's Interactions API.
//
// Read 2026-12-09:
//   https://ai.google.dev/gemini-api/docs/image-generation.md.txt
//   https://ai.google.dev/api/interactions-api.md.txt
//   https://ai.google.dev/gemini-api/docs/imagen.md.txt
// What they say and this follows (they differ from what was true a year ago):
//   - Image models are reached with `POST https://generativelanguage.googleapis.com/v1beta/interactions`,
//     headers `x-goog-api-key` and `Api-Revision: 2026-05-20`, body { model, input, response_format }.
//     The docs no longer show `generateContent` for images, so it isn't used.
//   - `input` is a list of blocks: { type: "text", text } and, to change pictures,
//     { type: "image", mime_type, data (base64) }.
//   - `response_format: { type: "image", aspect_ratio, image_size, mime_type }` asks for pictures only.
//     aspect_ratio is one of 1:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9 1:8 8:1 1:4 4:1; image_size
//     512, 1K, 2K, 4K, 8K. PNG is asked for (the default can be JPEG).
//   - The answer is an interaction: `status` (completed, failed, incomplete, …), `steps[]` of type
//     "model_output" with `content[]` blocks { type: "image", data, mime_type } or { type: "text" },
//     and `errors[]` ({ code, message }). `store: false` keeps it from being kept for later.
//   - "The model won't always follow the exact number of image outputs": each picture is its own request.
//   - Models: gemini-nano-banana-3 (the default here), gemini-nano-banana-2.1,
//     gemini-3.1-flash-lite-image, gemini-3.1-flash-image, gemini-3-pro-image, gemini-2.5-flash-image.
//   - Imagen is shut down ("Imagen models are shut down. Use Nano Banana"), so it has no adapter.
//   - The docs give no code for a content refusal. A request turned down reads as an error whose
//     words name safety or policy, or as an answer with text and no picture; both are told apart
//     from a failure of the service by those words (SOUNDS_REFUSED). This is the one inference here.
//   - "Configure a client timeout of 300 seconds or higher" for large pictures (REQUEST_MS is 6 minutes).
// Not verified against the live service.
import { ImageError, SOUNDS_REFUSED, WORDS, aspectOr, cleanDetail, failure, fromBase64, send } from "./common.mjs";

export const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
export const GEMINI_REVISION = "2026-05-20";
export const GEMINI_DEFAULT_MODEL = "gemini-nano-banana-3";
export const GEMINI_MODELS = ["gemini-nano-banana-3", "gemini-nano-banana-2.1", "gemini-3.1-flash-lite-image", "gemini-3.1-flash-image", "gemini-3-pro-image", "gemini-2.5-flash-image"];

const refusedGemini = (json, text) => SOUNDS_REFUSED.test(String(json?.error?.message ?? text ?? ""));

export async function gemini(req, { fetch: fetcher, key, signal, timeoutMs, onProgress = () => {} }) {
  if (!key) throw new ImageError("setup", "Add a Gemini API key in Settings › Advanced › Image generation.");
  const model = req.model || GEMINI_DEFAULT_MODEL;
  const input = [{ type: "text", text: req.prompt }, ...(req.inputs ?? []).map((image) => ({ type: "image", mime_type: image.mime, data: image.bytes.toString("base64") }))];
  const body = JSON.stringify({ model, input, response_format: { type: "image", aspect_ratio: aspectOr(req.aspect), image_size: "1K", mime_type: "image/png" }, store: false });
  const headers = { "x-goog-api-key": key, "content-type": "application/json", "api-revision": GEMINI_REVISION };
  const out = [];
  for (let n = 0; n < req.count; n++) {
    if (req.count > 1) onProgress("Making image " + (n + 1) + " of " + req.count, n / req.count);
    const answer = await send(fetcher, GEMINI_BASE + "/interactions", { method: "POST", headers, body }, { signal, timeoutMs, secrets: [key] });
    if (answer.status < 200 || answer.status > 299) {
      const message = String(answer.json?.error?.message ?? "");
      if (/api key not valid|api_key_invalid/i.test(message)) throw new ImageError("setup", "Gemini turned down the key. Check it in Settings › Advanced › Image generation.", cleanDetail(message, [key]));
      throw failure(answer.status, answer.json, answer.text, { secrets: [key], refused: refusedGemini, name: "Gemini" });
    }
    out.push(...picturesOfInteraction(answer.json, [key]));
  }
  return out.slice(0, req.count);
}

/** The pictures of one interaction, or the error it stands for. */
export function picturesOfInteraction(json, secrets = []) {
  const status = String(json?.status ?? "");
  const blocks = (Array.isArray(json?.steps) ? json.steps : []).filter((step) => step?.type === "model_output").flatMap((step) => (Array.isArray(step.content) ? step.content : []));
  const pictures = blocks.filter((block) => block?.type === "image" && typeof block.data === "string" && block.data).map((block) => ({ bytes: fromBase64(block.data) }));
  if (pictures.length) return pictures;
  const said = blocks.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text).join(" ");
  const error = (Array.isArray(json?.errors) ? json.errors : [])[0];
  const detail = cleanDetail(error?.message || said || (status ? "The interaction ended " + status + "." : ""), secrets);
  if (SOUNDS_REFUSED.test(said) || SOUNDS_REFUSED.test(String(error?.message ?? ""))) throw new ImageError("refused", WORDS.refused, detail);
  if (status === "failed" || status === "cancelled") throw new ImageError("provider", WORDS.provider, detail);
  throw new ImageError("provider", "Gemini answered without a picture.", detail);
}
