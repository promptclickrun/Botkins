// Image servers on this computer or the private network that don't speak the OpenAI Images API:
// the AUTOMATIC1111 / Forge web UI API, and ComfyUI. (A local server that does speak it, such as
// LocalAI, goes through openai.mjs `compatible`.)
//
// AUTOMATIC1111 / Forge. Read 2026-12-09:
//   https://github.com/AUTOMATIC1111/stable-diffusion-webui/wiki/API (the wiki says its own /docs is
//   the reference; the source below is what it serves)
//   https://raw.githubusercontent.com/AUTOMATIC1111/stable-diffusion-webui/master/modules/api/api.py
//   https://raw.githubusercontent.com/AUTOMATIC1111/stable-diffusion-webui/master/modules/api/models.py
// What they say and this follows:
//   - The web UI must run with `--api`. `POST /sdapi/v1/txt2img` { prompt, width, height,
//     batch_size, override_settings } answers { images: [base64], parameters, info }.
//   - `POST /sdapi/v1/img2img` takes the same plus `init_images` (base64) and `denoising_strength`.
//   - `GET /sdapi/v1/progress?skip_current_image=true` answers { progress (0 to 1), eta_relative,
//     state, textinfo } while a picture is made: that is the item's progress.
//   - `POST /sdapi/v1/interrupt` stops the picture being made (the turn's Stop).
//   - `override_settings.sd_model_checkpoint` picks a checkpoint for one request.
//   Forge keeps the same API; it is expected to work, not verified.
//
// ComfyUI. Read 2026-12-09:
//   https://docs.comfy.org/development/comfyui-server/comms_routes.md
//   https://raw.githubusercontent.com/comfyanonymous/ComfyUI/master/script_examples/basic_api_example.py
//   https://raw.githubusercontent.com/comfyanonymous/ComfyUI/master/script_examples/websockets_api_example.py
// What they say and this follows:
//   - `POST /prompt` { prompt: <graph in the API format>, client_id } queues a graph and answers
//     { prompt_id, number }, or { error, node_errors } when it doesn't validate.
//   - `GET /history/<prompt_id>` holds the finished run: `outputs[node].images[]` of
//     { filename, subfolder, type }, and `status` ({ status_str, completed, messages }).
//   - `GET /view?filename=&subfolder=&type=` is the picture.
//   - `POST /interrupt` stops what runs; `POST /queue { delete: [id] }` takes a waiting one out.
//   - The graph is ComfyUI's own default text-to-image workflow (the example's: checkpoint loader,
//     two text encoders, empty latent, KSampler, VAE decode, save). It needs a checkpoint name, which
//     is the model setting. Only new pictures are made: changing a picture needs a graph of the
//     person's own, which this doesn't take. Progress is "In queue" or "Making the image" (the
//     step count comes only over its WebSocket, which isn't used).
import { randomUUID } from "node:crypto";
import { ImageError, PIXEL_SIZES, WORDS, aspectOr, cleanDetail, failure, fromBase64, send } from "./common.mjs";

export const A1111_DEFAULT = "http://127.0.0.1:7860";
export const COMFY_DEFAULT = "http://127.0.0.1:8188";
const POLL_MS = 1500;
const COMFY_LIMIT_MS = 10 * 60_000;
const nap = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function a1111(req, { fetch: fetcher, base, signal, timeoutMs, onProgress = () => {}, sleep = nap, pollMs = POLL_MS }) {
  if (!base) throw new ImageError("setup", "Add the web UI's address in Settings › Advanced › Image generation.");
  const [width, height] = PIXEL_SIZES[aspectOr(req.aspect)];
  const body = {
    prompt: req.prompt,
    width,
    height,
    batch_size: req.count,
    ...(req.model && { override_settings: { sd_model_checkpoint: req.model } }),
    ...(req.inputs?.length && { init_images: req.inputs.map((image) => image.bytes.toString("base64")), denoising_strength: 0.75 }),
  };
  const route = req.inputs?.length ? "/sdapi/v1/img2img" : "/sdapi/v1/txt2img";
  let done = false;
  const watch = (async () => {
    await sleep(pollMs);
    while (!done && !signal?.aborted) {
      const progress = await send(fetcher, base + "/sdapi/v1/progress?skip_current_image=true", { method: "GET" }, { signal, timeoutMs: 10_000 }).catch(() => null);
      const share = Number(progress?.json?.progress);
      if (!done && Number.isFinite(share) && share > 0) onProgress("Making the image · " + Math.round(share * 100) + "%", share);
      await sleep(pollMs);
    }
  })();
  const interrupt = () => fetcher(base + "/sdapi/v1/interrupt", { method: "POST" }).catch(() => {});
  signal?.addEventListener("abort", interrupt, { once: true });
  try {
    const answer = await send(fetcher, base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }, { signal, timeoutMs });
    if (answer.status === 404) throw new ImageError("setup", "The web UI's API isn't on. Start it with --api.", "HTTP 404");
    if (answer.status < 200 || answer.status > 299) throw failure(answer.status, answer.json, answer.text, { name: "The web UI" });
    const images = Array.isArray(answer.json?.images) ? answer.json.images.filter((image) => typeof image === "string" && image) : [];
    if (!images.length) throw new ImageError("invalid", WORDS.invalid, "The web UI answered with no picture.");
    // With several in a batch the web UI may put a grid of them first: the last `count` are the pictures.
    return images.slice(-req.count).map((image) => ({ bytes: fromBase64(image) }));
  } finally {
    done = true;
    signal?.removeEventListener("abort", interrupt);
    void watch.catch(() => {});
  }
}

/** ComfyUI's default text-to-image graph (script_examples/basic_api_example.py), filled in. */
export function comfyGraph({ prompt, checkpoint, width, height, count, seed }) {
  return {
    3: { class_type: "KSampler", inputs: { cfg: 8, denoise: 1, latent_image: ["5", 0], model: ["4", 0], negative: ["7", 0], positive: ["6", 0], sampler_name: "euler", scheduler: "normal", seed, steps: 20 } },
    4: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
    5: { class_type: "EmptyLatentImage", inputs: { batch_size: count, height, width } },
    6: { class_type: "CLIPTextEncode", inputs: { clip: ["4", 1], text: prompt } },
    7: { class_type: "CLIPTextEncode", inputs: { clip: ["4", 1], text: "" } },
    8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
    9: { class_type: "SaveImage", inputs: { filename_prefix: "Botkins", images: ["8", 0] } },
  };
}

export async function comfyui(req, { fetch: fetcher, base, signal, timeoutMs, onProgress = () => {}, sleep = nap, pollMs = POLL_MS, limitMs = COMFY_LIMIT_MS, seed = Math.floor(Math.random() * 2 ** 31) }) {
  if (!base) throw new ImageError("setup", "Add ComfyUI's address in Settings › Advanced › Image generation.");
  if (!req.model) throw new ImageError("setup", "Name the ComfyUI checkpoint to use (a file in its models/checkpoints folder) in Settings › Advanced › Image generation.");
  if (req.inputs?.length) throw new ImageError("setup", "ComfyUI here makes new pictures only. Choose another image provider to change a picture.");
  const [width, height] = PIXEL_SIZES[aspectOr(req.aspect)];
  const graph = comfyGraph({ prompt: req.prompt, checkpoint: req.model, width, height, count: req.count, seed });
  const queued = await send(fetcher, base + "/prompt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt: graph, client_id: randomUUID() }) }, { signal, timeoutMs: 30_000 });
  if (queued.status < 200 || queued.status > 299 || !queued.json?.prompt_id) {
    const nodes = queued.json?.node_errors ? Object.values(queued.json.node_errors).flatMap((node) => (node?.errors ?? []).map((e) => e?.details || e?.message)).filter(Boolean).join("; ") : "";
    const detail = cleanDetail([queued.json?.error?.message, nodes].filter(Boolean).join(": ") || "HTTP " + queued.status);
    throw new ImageError(/ckpt_name|value not in list/i.test(detail) ? "setup" : "provider", /ckpt_name|value not in list/i.test(detail) ? "ComfyUI doesn't have that checkpoint." : WORDS.provider, detail);
  }
  const id = queued.json.prompt_id;
  const stop = () => {
    fetcher(base + "/queue", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ delete: [id] }) }).catch(() => {});
    fetcher(base + "/interrupt", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prompt_id: id }) }).catch(() => {});
  };
  signal?.addEventListener("abort", stop, { once: true });
  const started = Date.now();
  try {
    onProgress(Number(queued.json.number) > 0 ? "In queue" : "Making the image");
    for (;;) {
      if (signal?.aborted) throw new ImageError("stopped");
      if (Date.now() - started > limitMs) {
        stop();
        throw new ImageError("timeout");
      }
      await sleep(pollMs);
      const history = await send(fetcher, base + "/history/" + encodeURIComponent(id), { method: "GET" }, { signal, timeoutMs: 15_000 });
      const entry = history.json?.[id];
      if (!entry) continue;
      onProgress("Making the image");
      const state = entry.status?.status_str;
      if (state === "error") {
        const said = (entry.status?.messages ?? []).map((m) => m?.[1]?.exception_message).filter(Boolean).join("; ");
        throw new ImageError("provider", WORDS.provider, cleanDetail(said || "ComfyUI reported an error."));
      }
      const files = Object.values(entry.outputs ?? {}).flatMap((output) => (Array.isArray(output?.images) ? output.images : [])).filter((file) => file?.type === "output" && typeof file.filename === "string");
      if (!files.length) {
        if (entry.status?.completed) throw new ImageError("invalid", WORDS.invalid, "ComfyUI finished with no picture.");
        continue;
      }
      const out = [];
      for (const file of files.slice(0, req.count)) {
        const query = new URLSearchParams({ filename: file.filename, subfolder: file.subfolder ?? "", type: file.type });
        const picture = await send(fetcher, base + "/view?" + query, { method: "GET" }, { signal, timeoutMs });
        if (picture.status < 200 || picture.status > 299) throw new ImageError("provider", "Couldn't read the picture from ComfyUI.", "HTTP " + picture.status);
        out.push({ bytes: picture.bytes });
      }
      return out;
    }
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}
