import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Worker } from "node:worker_threads";
import { writeAtomic } from "./atomic-write.mjs";
import { faceId, isFaceId } from "./link/face-market.mjs";
import { remoteArgs } from "./link/methods.mjs";

const library = dir => join(dir, "generated-avatars");
const savedFile = (dir, id) => join(library(dir), `${id}.json`);
export const hasSavedAvatar = (dir, id) => isFaceId(id) && existsSync(savedFile(dir, id));
const drawingId = drawing => faceId(createHash("sha256").update(JSON.stringify(drawing)).digest("hex"));
const entry = ({ id, drawing }) => ({ id, name: drawing.name });
function readFace(dir, id) {
  if (!hasSavedAvatar(dir, id)) return null;
  const face = JSON.parse(readFileSync(savedFile(dir, id), "utf8"));
  if (face.id !== id || drawingId(face.drawing) !== id) throw new Error("This saved avatar is damaged.");
  return face;
}

function installed({ id, drawing, source, colors, geometry }) {
  return { id, name: drawing.name, source, geometry, ...colors, generated: true };
}

export function savedAvatarFaces(dir) {
  const root = library(dir);
  if (!existsSync(root)) return [];
  return readdirSync(root).filter(name => name.endsWith(".json")).flatMap(name => {
    try {
      const face = readFace(dir, name.slice(0, -5));
      return face ? [installed(face)] : [];
    } catch (error) {
      console.warn("Could not load saved avatar:", name, error.message);
      return [];
    }
  });
}

export function savedAvatarSource(dir, id) {
  try {
    return readFace(dir, id)?.source ?? null;
  } catch (error) {
    console.warn("Could not render a saved avatar", error);
    return null;
  }
}

// Rasterizing the masks and encoding WebP must not block chat, Link heartbeats or Cancel.
async function compile(drawing, signal, checkQuality = false) {
  signal?.throwIfAborted();
  const worker = new Worker(new URL("./avatar-worker.mjs", import.meta.url), { workerData: { drawing, checkQuality }, execArgv: [] });
  let abort;
  try {
    return await new Promise((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      worker.once("message", ({ face, problem }) => {
        if (problem) reject(Object.assign(new Error(problem), { name: "AvatarDrawingError" }));
        else resolve(face);
      });
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("The avatar renderer stopped before finishing.")));
    });
  } finally {
    signal?.removeEventListener("abort", abort);
    await worker.terminate();
  }
}

// Paired computers send structured paths only. Revalidate and serialize here, never forward remote markup.
export async function renderGeneratedFace(id, drawing) {
  if (!isFaceId(id)) throw new Error("Choose a saved avatar.");
  const face = await compile(drawing);
  if (drawingId(face.drawing) !== id) throw new Error("The drawing did not match the requested avatar.");
  return installed({ ...face, id });
}

export function avatarStudio({ dataDir, workspace, draw = async options => (await import("./avatar-model.mjs")).drawAvatar(options) }) {
  // Save accepts a preview token, never caller-supplied model output, paths, or images.
  const jobs = new Map();
  function cancel({ token }) {
    const job = jobs.get(token);
    if (!job) return;
    jobs.delete(token);
    clearTimeout(job.expiry);
    job.controller.abort();
    job.advance?.();
  }
  function get(token) {
    const job = jobs.get(token);
    if (!job) throw new Error("That avatar preview expired. Generate it again.");
    return job;
  }
  return {
    generate(input) {
      const [request] = remoteArgs("avatars.generate", [input]);
      const parent = request.refine ? get(request.refine) : null;
      if (parent && !parent.face) throw new Error("Wait for the avatar preview before refining it.");
      const description = parent?.description ?? request.description;
      // Refine owns a distinct job. Stop, failure and expiry cannot replace the original.
      const refine = parent?.face;
      const token = randomBytes(24).toString("hex");
      const controller = new AbortController();
      const { signal } = controller;
      const job = { description, controller, stage: 0, expiry: setTimeout(() => cancel({ token }), 30 * 60_000).unref() };
      jobs.set(token, job);
      const check = async (drawing, stop = signal) => {
        signal.throwIfAborted();
        job.stage = 1;
        job.advance?.();
        return compile(drawing, stop, true);
      };
      job.done = Promise.resolve().then(() => draw({ workspace, description, refine, signal, compile: check })).then(face => {
        signal.throwIfAborted();
        job.face = { ...face, id: drawingId(face.drawing) };
      }).catch(error => { job.error = error; });
      return { token };
    },
    async result({ token, stage }) {
      const job = get(token);
      const timer = new AbortController();
      try {
        if (stage === job.stage || stage === undefined) {
          await Promise.race([job.done, new Promise(resolve => { job.advance = resolve; }), wait(15_000, null, { signal: timer.signal })]);
        }
      } finally {
        timer.abort();
        job.advance = undefined;
      }
      get(token);
      if (job.error) {
        cancel({ token });
        throw job.error;
      }
      if (!job.face) return { pending: true, stage: job.stage };
      return { pending: false, ...entry(job.face), preview: `data:image/png;base64,${job.face.preview}` };
    },
    cancel,
    save({ token }) {
      const job = get(token);
      if (!job.face) throw new Error("Wait for the avatar preview before saving.");
      const { preview, ...face } = job.face;
      if (!job.saved) {
        mkdirSync(library(dataDir), { recursive: true, mode: 0o700 });
        writeAtomic(savedFile(dataDir, face.id), JSON.stringify(face));
        job.saved = true;
      }
      return entry(face);
    },
    list: () => savedAvatarFaces(dataDir).map(({ id, name }) => ({ id, name })),
    read(input) {
      const [{ id, format }] = remoteArgs("avatars.read", [input]);
      const face = readFace(dataDir, id);
      if (!face) return null;
      if (format === "drawing") return face.drawing;
      const { colors, geometry, original, layers } = face;
      return { ...entry(face), colors, geometry, original, layers };
    },
    close() { for (const token of jobs.keys()) cancel({ token }); },
  };
}
