// Installs, checks and removes local speech models (catalog.mjs) under <data>/speech-models.
// Follows link/proton-install.mjs: each file is streamed through SHA-256 with a size cap, kept in a
// staging folder, and the whole model is renamed into place only when every file matches, so a
// failure never leaves a half-installed model. Unlike Proton Pass the files are large, so the
// staging folder survives a cancel or a lost connection and the next install resumes each file
// with an HTTP Range request (a server that ignores Range sends it whole and it is hashed again).
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Failure } from "../link/tools.mjs";
import { catalogModel, modelBytes, SPEECH_CATALOG } from "./catalog.mjs";

const MARKER = "installed.json";
const STAGE = ".partial";
const CANCELED = "Install canceled.";
const damaged = () => new Failure("The download was damaged. Try again.");

/** SHA-256 of a file on disk, streamed. */
export async function hashFile(path, sha = createHash("sha256")) {
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha;
}

export class SpeechModels {
  /**
   * @param dir       Where models live (<data>/speech-models).
   * @param fetcher   fetch (tests pass a fake).
   * @param engines   { [hostEngine]: true } for the engines this computer can run (from the helper).
   * @param changed   Called when a job's state or progress changes (the link resends the voice part).
   */
  constructor({ dir, fetcher = fetch, engines = () => ({}), changed = () => {}, catalog = SPEECH_CATALOG, now = Date.now }) {
    this.dir = dir;
    this.fetcher = fetcher;
    this.engines = engines;
    this.changed = changed;
    this.catalog = catalog;
    this.now = now;
    this.jobs = new Map();
    this.installed = new Map();
    this.lastPush = 0;
  }

  model(id) {
    const model = this.catalog === SPEECH_CATALOG ? catalogModel(id) : this.catalog.find((m) => m.id === id);
    if (!model) throw new Failure("Botkins doesn't know that speech model.");
    return model;
  }
  folder(model) {
    return join(this.dir, model.id);
  }
  supported(model) {
    return !!model.hostEngine && !!this.engines()[model.hostEngine];
  }

  /** Reads which models are installed (by marker and sizes; hashes were checked at install). */
  async load() {
    for (const model of this.catalog) this.installed.set(model.id, await this.complete(model));
    this.changed();
  }
  async complete(model) {
    try {
      const marker = JSON.parse(await readFile(join(this.folder(model), MARKER), "utf8"));
      if (marker.version !== model.version) return false;
      for (const file of model.files) {
        const info = await lstat(join(this.folder(model), file.path));
        if (!info.isFile() || info.size !== file.size) return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  isInstalled(id) {
    return this.installed.get(id) === true;
  }

  /** The list for Settings: catalog facts, this computer's state and any job's progress. */
  list() {
    return this.catalog.map((model) => {
      const job = this.jobs.get(model.id);
      return {
        id: model.id,
        kind: model.kind,
        name: model.name,
        detail: model.detail,
        license: model.license,
        licenseUrl: model.licenseUrl,
        attribution: model.attribution,
        languages: [...model.languages],
        voices: model.voices.map((voice) => ({ ...voice })),
        sizeBytes: modelBytes(model),
        sizeMB: Math.round(modelBytes(model) / 1e6),
        minPhoneRamMB: model.minPhoneRamMB,
        supported: this.supported(model),
        installed: this.isInstalled(model.id),
        preview: !!model.preview || this.isInstalled(model.id),
        ...(job && { job: { id: job.id, state: job.state, received: job.received, total: job.total, ...(job.error && { error: job.error }) } }),
      };
    });
  }

  /** What an install will do, shown before it starts: the size and where it goes. */
  plan(id) {
    const model = this.model(id);
    return { id: model.id, name: model.name, sizeBytes: modelBytes(model), destination: this.folder(model), license: model.license, files: model.files.length, supported: this.supported(model) };
  }

  /** Starts (or resumes) an install. Returns { jobId } at once; progress shows in list(). */
  install(id) {
    const model = this.model(id);
    if (!this.supported(model)) throw new Failure(model.name + " can't run on this computer yet.");
    if (this.isInstalled(model.id)) return { jobId: null, installed: true };
    const running = this.jobs.get(model.id);
    if (running && running.state === "downloading") return { jobId: running.id };
    const controller = new AbortController();
    const job = { id: randomBytes(9).toString("hex"), model: model.id, state: "downloading", received: 0, total: modelBytes(model), controller };
    this.jobs.set(model.id, job);
    this.changed();
    job.task = this.run(model, job).then(
      () => {
        job.state = "done";
        this.installed.set(model.id, true);
        this.jobs.delete(model.id);
      },
      (error) => {
        if (controller.signal.aborted) {
          job.state = "canceled";
          this.jobs.delete(model.id);
        } else {
          job.state = "failed";
          job.error = error instanceof Failure ? error.message : "The model couldn't be downloaded. Try again.";
        }
      },
    ).finally(() => this.changed());
    return { jobId: job.id };
  }

  status(jobId) {
    for (const job of this.jobs.values()) if (job.id === jobId) return { jobId, model: job.model, state: job.state, received: job.received, total: job.total, ...(job.error && { error: job.error }) };
    return { jobId, state: "gone" };
  }

  /** Stops a download. What was fetched stays in the staging folder, so Install resumes it. */
  async cancel(id) {
    const job = this.jobs.get(this.model(id).id);
    if (!job) return { canceled: false };
    job.controller.abort(new Failure(CANCELED));
    await job.task;
    return { canceled: true };
  }

  /** Deletes the model and anything staged for it. Not while it downloads. */
  async remove(id) {
    const model = this.model(id);
    const job = this.jobs.get(model.id);
    if (job?.state === "downloading") throw new Failure("Cancel the download first.");
    this.jobs.delete(model.id);
    await rm(this.folder(model), { recursive: true, force: true });
    await rm(join(this.dir, STAGE, model.id), { recursive: true, force: true });
    this.installed.set(model.id, false);
    this.changed();
    return { removed: true };
  }

  progress(job, bytes) {
    job.received += bytes;
    const now = this.now();
    if (now - this.lastPush >= 250) {
      this.lastPush = now;
      this.changed();
    }
  }

  async run(model, job) {
    const stage = join(this.dir, STAGE, model.id);
    await mkdir(stage, { recursive: true, mode: 0o700 });
    for (const file of model.files) {
      job.controller.signal.throwIfAborted();
      await this.fetchFile(file, join(stage, file.path), job);
    }
    await writeFile(join(stage, MARKER), JSON.stringify({ id: model.id, version: model.version, at: new Date(this.now()).toISOString() }) + "\n", { mode: 0o600 });
    job.controller.signal.throwIfAborted();
    await rm(this.folder(model), { recursive: true, force: true });
    await rename(stage, this.folder(model));
  }

  /** One file: kept if already complete, resumed from what is staged, else downloaded whole. */
  async fetchFile(file, path, job) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    let have = 0;
    try {
      have = (await stat(path)).size;
    } catch {
      have = 0;
    }
    if (have > file.size) {
      await rm(path, { force: true });
      have = 0;
    }
    if (have === file.size) {
      if ((await hashFile(path)).digest("hex") === file.sha256) {
        this.progress(job, have);
        return;
      }
      await rm(path, { force: true });
      have = 0;
    }
    const sha = createHash("sha256");
    if (have) await hashFile(path, sha);
    const response = await this.fetcher(file.url, { signal: job.controller.signal, redirect: "follow", headers: have ? { Range: `bytes=${have}-` } : {} });
    if (!(response.status === 200 || response.status === 206) || !response.body) throw new Failure("Botkins couldn't download the model. Check the internet connection and try again.");
    // A server that ignores Range answers 200 with the whole file: start that file again.
    if (response.status === 200 && have) return this.stream(file, path, job, response, createHash("sha256"), 0, "w");
    this.progress(job, have);
    await this.stream(file, path, job, response, sha, have, have ? "a" : "w");
  }

  async stream(file, path, job, response, sha, start, flags) {
    let length = start;
    const self = this;
    await pipeline(
      Readable.fromWeb(response.body),
      new Transform({
        transform(chunk, _encoding, next) {
          length += chunk.length;
          if (length > file.size) return next(damaged());
          sha.update(chunk);
          self.progress(job, chunk.length);
          next(null, chunk);
        },
      }),
      createWriteStream(path, { flags, mode: 0o600 }),
      { signal: job.controller.signal },
    );
    if (length !== file.size || sha.digest("hex") !== file.sha256) {
      await rm(path, { force: true });
      throw damaged();
    }
  }
}
