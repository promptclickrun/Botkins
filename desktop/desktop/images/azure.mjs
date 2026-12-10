// Azure AI Foundry / Azure OpenAI image models, on the endpoint and key of the Azure Foundry model
// provider (desktop/providers/keyed: the endpoint is kept as `<origin>/openai/v1`, the key in the
// vault). A model here is a deployment's name.
//
// Read 2026-12-09:
//   https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/dall-e   (last updated 2026-04-17)
//   https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-flux   (2026-07-24)
//   https://learn.microsoft.com/en-us/azure/foundry/foundry-models/how-to/use-foundry-models-mai    (2026-09-21)
// What they say and this follows:
//   - GPT Image deployments (gpt-image-1.5, gpt-image-2 …) and FLUX deployments through the Image
//     API: `POST <origin>/openai/v1/images/generations?api-version=preview` with an `api-key` header
//     and `model` set to the deployment's name; the answer is `data[].b64_json` (FLUX may answer
//     `data[].url`). Sizes 1024x1024, 1024x1536 and 1536x1024 (gpt-image-2 takes more; the three are
//     sent so every deployment takes them). n is 1 to 10. WEBP isn't supported, so PNG is asked for.
//   - Edits: `POST <origin>/openai/deployments/<deployment>/images/edits?api-version=<version>` as
//     multipart with `image[]` files (the docs' example version is 2025-04-01-preview; the Foundry
//     provider's own api version is used when it has one). FLUX documents the v1 path for edits.
//   - A content refusal is `error.code = "contentFilter"` ("Your task failed as a result of our
//     safety system." or "Generated image was filtered …").
//   - MAI image models (MAI-Image-2.x) have their own route: `POST <origin>/mai/v1/images/generations`
//     with { model, prompt, width, height } and `api-key`, answering `data[].b64_json`; edits are
//     multipart to `<origin>/mai/v1/images/edits` with `image` repeated, up to five pictures. The
//     docs show no `n`, so several pictures are several requests.
//   - FLUX's provider-specific (Black Forest Labs) route is not used: its answer shape isn't
//     documented on that page.
// Not verified against a live resource.
import { ImageError, PIXEL_SIZES, aspectOr, failure, send } from "./common.mjs";
import { imagesApi, picturesOf, refusedOpenAI } from "./openai.mjs";

export const AZURE_EDIT_VERSION = "2025-04-01-preview";

/** Which route a deployment takes: "mai" for MAI image models (by name, or as the person set it), else the Image API. */
export function azureRoute(deployment, route) {
  if (route === "mai" || route === "images") return route;
  return /(^|[-_.\s])mai[-_.]?image/i.test(String(deployment ?? "")) ? "mai" : "images";
}

/** The resource's origin from the Foundry provider's endpoint. */
export function azureOrigin(endpoint) {
  try {
    return new URL(String(endpoint)).origin;
  } catch {
    return "";
  }
}

export async function azure(req, { fetch, key, endpoint, apiVersion, route, signal, timeoutMs }) {
  const origin = azureOrigin(endpoint);
  if (!key || !origin) throw new ImageError("setup", "Set up Azure Foundry in Settings › Model providers first (its endpoint and key).");
  if (!req.model) throw new ImageError("setup", "Name the image deployment of your Azure resource in Settings › Advanced › Image generation.");
  const headers = { "api-key": key };
  const ctx = { fetch, headers, name: "Azure", secrets: [key], signal, timeoutMs };
  if (azureRoute(req.model, route) === "mai") return mai(req, { ...ctx, origin });
  return imagesApi(req, {
    ...ctx,
    base: origin + "/openai/v1",
    query: "?api-version=preview",
    sizes: "classic",
    extras: { output_format: "png" },
    editForm: "multipart",
    editUrl: origin + "/openai/deployments/" + encodeURIComponent(req.model) + "/images/edits",
    editQuery: "?api-version=" + encodeURIComponent(apiVersion || AZURE_EDIT_VERSION),
  });
}

async function mai(req, { fetch: fetcher, headers, name, secrets, signal, timeoutMs, origin }) {
  const [width, height] = PIXEL_SIZES[aspectOr(req.aspect)];
  const out = [];
  for (let n = 0; n < req.count; n++) {
    let answer;
    if (req.inputs?.length) {
      const form = new FormData();
      form.append("model", req.model);
      form.append("prompt", req.prompt);
      req.inputs.slice(0, 5).forEach((image, index) => form.append("image", new Blob([image.bytes], { type: image.mime }), image.name || "image-" + (index + 1)));
      answer = await send(fetcher, origin + "/mai/v1/images/edits", { method: "POST", headers, body: form }, { signal, timeoutMs, secrets });
    } else {
      answer = await send(fetcher, origin + "/mai/v1/images/generations", { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ model: req.model, prompt: req.prompt, width, height }) }, { signal, timeoutMs, secrets });
    }
    if (answer.status < 200 || answer.status > 299) throw failure(answer.status, answer.json, answer.text, { secrets, refused: refusedOpenAI, name });
    out.push(...(await picturesOf(answer.json, { fetch: fetcher, signal, timeoutMs, secrets, name })).slice(0, 1));
  }
  return out;
}
