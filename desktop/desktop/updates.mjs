// Update sources are fixed by the application. A chat, tool argument or release note cannot supply a URL.
import semver from "semver";
import { discardBeforePreview } from "./preview-backup.mjs";
import { defineTool } from "./providers/provider.mjs";

export const releasePage = "https://github.com/promptclickrun/Botkins/releases/latest";
const repoPage = releasePage.slice(0, -"/releases/latest".length);
const downloadBase = (version) => repoPage + "/releases/download/v" + version + "/";

// Preview builds (Settings › Updates, off unless switched on). A preview is a GitHub prerelease
// versioned X.Y.Z-preview.N. It is never the latest release, so with the switch off nothing here
// ever sees one. With it on, the newest preview that has this computer's files is offered when it
// is newer than the latest stable release. Signatures and checksums are checked the same way.
const PREVIEW = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)-preview\.[1-9]\d*$/;
export const isPreview = (version) => PREVIEW.test(String(version));
/** Where a release is downloaded by hand: the latest release's page, or the preview's own. */
export const releaseUrl = (version) => (isPreview(version) ? repoPage + "/releases/tag/v" + version : releasePage);
/**
 * The oldest stable release that has been checked to open the data this build writes. A preview
 * build names it before it is published; null promises nothing, and going back says so first.
 */
export const OPENS_BACK_TO = null;

/** What to say before going back from `from` to `to`, or nothing when `to` is known to open the data. */
export function goBackWarning(from, to, { opensBackTo = OPENS_BACK_TO, backup } = {}) {
  if (opensBackTo && semver.gte(to, opensBackTo)) return undefined;
  return "Botkins can't promise that " + to + " opens everything " + from + " saved. Your data stays as it is now: the copy made before the preview is not restored." + (backup ? " That copy is in " + backup + "." : "");
}
// Finding the latest release.
//
// GitHub's API names a release and every file in it in one answer, but it answers an address
// that is not signed in only 60 times an hour, and counts everyone behind that address
// together: a server in a cloud, an office behind one router. So a computer can be refused
// through no fault of its own. The release page itself has no such limit: /releases/latest
// answers with a redirect to the latest stable release, and what that release holds is in its
// own SHA256SUMS (the list an install checks the signature of anyway). So that is the way
// taken first by the apps, and the API is the second try. An explicitly authenticated caller
// asks the API first, which names every file.
//
// Each way either answers or says why not (`cause` below). An answer is never made out of a
// failure: a list that did not come is not an empty list, and a file that could not be asked
// about is not a file that isn't there. Only GitHub saying 404 means "not there", and for the
// list itself not even that: every release is published with its list, so a release without
// one is a broken release, and "this release has no build for your system" would be the wrong
// thing to say of it. Only the Mac app goes on without the list, because the two files it
// installs from are not in it and are asked for by name.

/** A way that did not answer, with the reason as a clause that fits after "GitHub did not say which release is the latest:". */
const cause = (clause) => Object.assign(new Error("GitHub did not say which release is the latest: " + clause + ". Try again later."), { clause });
const ask = async (fetcher, url, options) => {
  try {
    return await fetcher(url, { signal: AbortSignal.timeout(20000), ...options });
  } catch (error) {
    throw cause("it could not be reached (" + (error.cause?.code ?? error.name ?? "no answer") + ")");
  }
};

/** The latest stable release as GitHub's API tells it: { version, assets }. */
async function latestFromApi({ fetcher, token }) {
  const response = await ask(fetcher, "https://api.github.com/repos/promptclickrun/Botkins/releases/latest", {
    headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: "Bearer " + token }) },
    redirect: "follow",
  });
  if ([403, 429].includes(response.status)) throw cause("its API is not answering this address for now (it limits how often one address may ask)");
  if (response.status === 401) throw cause("its API did not accept the sign-in from GitHub CLI");
  if (response.status === 404) throw cause("its API names no published release of Botkins");
  if (!response.ok) throw cause("its API answered HTTP " + response.status);
  const data = await response.json();
  const version = semver.valid(data.tag_name);
  if (!version || data.draft || data.prerelease || semver.prerelease(version)) throw cause("the latest release has no stable desktop version");
  return { version, assets: (data.assets ?? []).map(a => a.name) };
}

/**
 * What a release holds, without the API: the files its SHA256SUMS lists, and of `others` the
 * ones that are there. `listOptional`: a release with no list is still asked about its files.
 */
async function releaseFiles(fetcher, version, others, { listOptional = false } = {}) {
  const base = downloadBase(version);
  const sums = await ask(fetcher, base + "SHA256SUMS", { redirect: "follow" });
  if (!sums.ok && !(listOptional && sums.status === 404)) throw cause("the list of what Botkins " + version + " holds did not come (HTTP " + sums.status + ")");
  const listed = sums.ok ? (await sums.text()).split(/\r?\n/).map((line) => /^[a-f0-9]{64} [ *](.+)$/.exec(line)?.[1]).filter(Boolean) : [];
  const asked = [...new Set(others)].filter((name) => !listed.includes(name));
  // A file that is there answers with a redirect to where it is kept; one that is not, with 404.
  // Any other answer says nothing about the file, so it is not taken for one.
  const there = await Promise.all(
    asked.map(async (name) => {
      const response = await ask(fetcher, base + name, { method: "HEAD", redirect: "manual" });
      if (response.status === 404) return false;
      if (response.status >= 200 && response.status < 400) return true;
      throw cause("it did not say whether Botkins " + version + " has " + name + " (HTTP " + response.status + ")");
    }),
  );
  return [...listed, ...(sums.ok ? ["SHA256SUMS"] : []), ...asked.filter((_, at) => there[at])];
}

/**
 * The same without the API: the version from where /releases/latest leads, and the files from
 * the release's SHA256SUMS. The files the Mac app's own updater takes are not in that list, so
 * the Mac app (`mac`) has each asked for by name; nobody else needs them, and nobody else asks.
 */
async function latestFromPage({ fetcher, mac }) {
  const page = await ask(fetcher, releasePage, { redirect: "manual" });
  // Only the project's own address counts: a page somebody put in the way (a sign-in page of a network, say) leads elsewhere.
  const tags = releasePage.replace(/latest$/, "tag/");
  const location = page.headers.get("location") ?? "";
  const tag = location.startsWith(tags) ? location.slice(tags.length) : "";
  const version = /^v[0-9A-Za-z.+-]+$/.test(tag) ? semver.valid(tag) : null;
  if (!version || tag !== "v" + version || semver.prerelease(version)) throw cause("its release page did not lead to a stable release of Botkins (HTTP " + page.status + ")");
  const others = ["SHA256SUMS.asc", ...(mac ? ["latest-mac.yml", ...["arm64", "x64", "universal"].map((arch) => "Botkins-" + version + "-" + arch + "-mac.zip")] : [])];
  return { version, assets: await releaseFiles(fetcher, version, others, { listOptional: mac }) };
}

/**
 * The latest stable release: { version, assets: [file names] }.
 * @param options.token  An optional GitHub sign-in for an authenticated caller.
 * @param options.mac    True for the Mac app, which installs from files that only it needs to hear of.
 */
export async function latestRelease({ fetcher = fetch, token, mac = false }) {
  const ways = token ? [latestFromApi, latestFromPage] : [latestFromPage, latestFromApi];
  const clauses = [];
  for (const way of ways) {
    try {
      return await way({ fetcher, token, mac });
    } catch (error) {
      // Both reasons are said, in the order they were met: either one alone could name the wrong cause.
      const clause = error.clause ?? String(error.message ?? error).replace(/\.$/, "");
      if (!clauses.includes(clause)) clauses.push(clause);
    }
  }
  throw cause(clauses.join("; "));
}

/** The preview versions GitHub's release feed names. The feed has no rate limit, and names no files. */
async function previewsFromFeed({ fetcher }) {
  const response = await ask(fetcher, repoPage + "/releases.atom", { redirect: "follow" });
  const text = response.ok ? await response.text() : "";
  // A sign-in page of a network answers too, and is not the feed.
  if (!text.includes("<feed")) throw cause("its release feed did not come (HTTP " + response.status + ")");
  const tag = repoPage + "/releases/tag/v";
  return [...text.matchAll(/href="([^"]+)"/g)].flatMap(([, href]) => (href.startsWith(tag) ? [{ version: href.slice(tag.length) }] : []));
}

/** The same from GitHub's API, which names each release's files too. */
async function previewsFromApi({ fetcher, token }) {
  const response = await ask(fetcher, "https://api.github.com/repos/promptclickrun/Botkins/releases?per_page=30", {
    headers: { Accept: "application/vnd.github+json", ...(token && { Authorization: "Bearer " + token }) },
    redirect: "follow",
  });
  if (!response.ok) throw cause("its API answered HTTP " + response.status);
  return (await response.json())
    .filter((release) => !release.draft && release.prerelease)
    .map((release) => ({ version: String(release.tag_name).replace(/^v/, ""), assets: (release.assets ?? []).map((asset) => asset.name) }));
}

/**
 * The newest preview newer than `after` that has this computer's files: { version, assets }.
 * { missing: version } when there are newer previews and none has them, {} when there is none.
 * @param options.files  (version) → [[file names]]: any one list, all there, is a build for this computer.
 */
export async function previewRelease({ fetcher = fetch, token, after, files }) {
  const ways = token ? [previewsFromApi, previewsFromFeed] : [previewsFromFeed, previewsFromApi];
  let list;
  let failed;
  for (const way of ways) {
    try {
      list = await way({ fetcher, token });
      break;
    } catch (error) {
      failed = error;
    }
  }
  if (!list) throw failed;
  const newer = list.filter(({ version }) => isPreview(version) && semver.gt(version, after)).sort((a, b) => semver.rcompare(a.version, b.version));
  let missing;
  for (const { version, assets } of newer.slice(0, 5)) {
    const sets = files(version);
    const held = assets ?? (await releaseFiles(fetcher, version, sets.flat().filter((name) => name !== "SHA256SUMS"), { listOptional: true }));
    // Every published preview carries its checksum list: a bare tag or a broken release doesn't.
    if (!held.includes("SHA256SUMS")) continue;
    if (sets.some((names) => names.every((name) => held.includes(name)))) return { version, assets: held };
    missing ??= version;
  }
  return missing ? { missing } : {};
}

/**
 * What to offer with preview builds on: the latest stable release, or a newer preview that has this
 * computer's files. `note` is said quietly, and stable is what stays on offer.
 */
export async function withPreview({ stable, current, files, previews = previewRelease }) {
  try {
    const found = await previews({ after: semver.gt(stable.version, current) ? stable.version : current, files });
    if (found.version) return { release: found };
    return { release: stable, ...(found.missing && { note: "Preview " + found.missing + " has no build for this computer yet" + (isPreview(current) ? "." : ", so it stays on stable.") }) };
  } catch {
    return { release: stable, note: "Couldn't check for preview builds, so only stable releases are shown." };
  }
}

/** How often installed hosts poll GitHub Releases for a newer stable version (uses the web release page, no API rate limit). */
export const UPDATE_CHECK_MS = 15 * 60 * 1000;
const UPDATE_INITIAL_MS = 12_000;
const UPDATE_RETRY_MS = [60_000, 3 * 60_000];
const UPDATE_RESUME_DELAY_MS = 5_000;
const UPDATE_RESUME_MIN_GAP_MS = 2 * 60_000;

/**
 * Schedules background update checks for an installed host: shortly after startup, every 15 minutes,
 * shortly after waking from sleep (throttled), and with bounded retry backoff if a check fails
 * transiently (for example before network or DNS settles on boot). Returns a `stop()` cleanup handle.
 */
export function scheduleUpdateChecks(updates, {
  power,
  initialMs = UPDATE_INITIAL_MS,
  intervalMs = UPDATE_CHECK_MS,
  retryMs = UPDATE_RETRY_MS,
  resumeDelayMs = UPDATE_RESUME_DELAY_MS,
  resumeMinGapMs = UPDATE_RESUME_MIN_GAP_MS,
  now = () => Date.now(),
} = {}) {
  let stopped = false;
  let retries = 0;
  let lastSuccess = 0;
  let retryTimer = null;
  let resumeTimer = null;

  const clearTimer = (handle) => {
    if (handle != null) clearTimeout(handle);
    return null;
  };

  const runCheck = () => {
    if (stopped) return;
    retryTimer = clearTimer(retryTimer);
    Promise.resolve(updates.check()).then(() => {
      if (stopped) return;
      retries = 0;
      lastSuccess = now();
    }, () => {
      if (stopped || retries >= retryMs.length) return;
      const delay = retryMs[retries++];
      retryTimer = setTimeout(runCheck, delay);
      retryTimer.unref?.();
    });
  };

  const initialTimer = setTimeout(runCheck, initialMs);
  initialTimer.unref?.();
  const periodicTimer = setInterval(runCheck, intervalMs);
  periodicTimer.unref?.();

  power?.onResume?.(() => {
    if (stopped) return;
    if (lastSuccess > 0 && now() - lastSuccess < resumeMinGapMs) return;
    resumeTimer = clearTimer(resumeTimer);
    resumeTimer = setTimeout(() => {
      resumeTimer = null;
      if (!stopped && (lastSuccess === 0 || now() - lastSuccess >= resumeMinGapMs)) runCheck();
    }, resumeDelayMs);
    resumeTimer.unref?.();
  });

  return () => {
    stopped = true;
    clearTimeout(initialTimer);
    clearInterval(periodicTimer);
    retryTimer = clearTimer(retryTimer);
    resumeTimer = clearTimer(resumeTimer);
  };
}

export class AppUpdates {
  /**
   * @param options.linuxAsset   (version, arch) → the name of the tarball a copy installed from one
   *   updates to. The desktop app's by default; the terminal host names its own.
   * @param options.unitMissing  What to say when that tarball is there and the updater isn't set up.
   * @param options.installBlocker  () → string | null: optional preflight check for host-specific
   *   conditions that prevent in-app updates (for example macOS App Translocation or unwritable bundle).
   * @param options.cannotInstall  What to say when asked to install and this copy can't. The desktop app's own words when left out.
   * @param options.auto   { get() → boolean, set(on) }: the choice to install a new release without
   *   being asked, on hosts with automatic installation. Left out, the host never does, and
   *   `status()` has no `auto`.
   * @param options.idle   () → true when no turn is under way: an install the host starts by itself waits for that.
   * @param options.last   () → how the last install ended ({ at, from, to, ok, message? }), or null.
   *   Read from where the install job wrote it, so it is still there after the restart.
   * @param options.words  { check, install }: how the bots' two tools describe themselves. The desktop app's by default.
   * @param options.preview  { get() → boolean, set(on) }: the "Preview builds" switch, on copies
   *   that can take one. Left out, `status()` has no `preview`.
   * @param options.previews  Finds the newest preview for this computer (previewRelease).
   * @param options.files  (version) → [[file names]]: what a preview must hold to be a build for this copy.
   * @param options.backup  (from, to) → where a copy of the data was saved, before the first preview goes on.
   * @param options.backupPath  () → where the last such copy is, or nothing.
   * @param options.previewUnitMissing  What to say when a Linux updater is too old to install a preview or go back.
   */
  constructor({ current, mac, linux, arch, latest, stage, restart, linuxUnitAvailable = async () => true, installBlocker = async () => null, notify = () => {},
    linuxAsset = (version, arch) => "botkins-desktop-" + version + (arch === "arm64" ? "-arm64" : "") + ".tar.gz",
    unitMissing = "Linux updates need the Botkins systemd updater unit.",
    cannotInstall, installFailure, auto, idle = () => true, last = () => null, autoPollMs = 5_000, log = () => {},
    preview, previews = previewRelease, backup, backupPath = () => null, previewUnitMissing, opensBackTo = OPENS_BACK_TO,
    files = (version) => this.mac
      ? [this.arch, "universal"].map((one) => ["Botkins-" + version + "-" + one + "-mac.zip", "latest-mac.yml"])
      : [[this.linuxAsset(version, this.arch), "SHA256SUMS", "SHA256SUMS.asc"]],
    words = {
      check: "Check the installed Botkins desktop version against the latest stable GitHub release.",
      install: "When the person asks to update Botkins, download its signed update and restart the app after this reply.",
    } }) {
    Object.assign(this, { current, mac, linux, arch, latest, stage, restart, linuxUnitAvailable, installBlocker, notify, linuxAsset, unitMissing, cannotInstall, installFailure, auto, idle, last, autoPollMs, log, words,
      preview, previews, files, backup, backupPath, previewUnitMissing, opensBackTo });
    this.state = { status: "idle", current, canInstall: false };
    this.watchers = new Set();
  }

  /**
   * What a window or a paired phone is shown ("app-update-v1"): the state, with `auto` on a host
   * that can install by itself and `last` when an install has ended here before.
   */
  status() {
    const last = this.lastInstall();
    // What a window or a phone is shown of the record is what the contract names; `back` is this computer's own.
    const { back, ...shown } = last ?? {};
    const backup = this.preview && this.backupPath();
    return { ...this.state, ...(this.auto && { auto: this.auto.get() === true }), ...(this.preview && { preview: this.wantsPreview() }), ...(backup && { backup }), ...(last && { last: shown }) };
  }
  wantsPreview() {
    return this.preview?.get() === true;
  }
  /** Switches preview builds on or off, and looks again at once. */
  setPreview(on) {
    if (!this.preview) throw new Error("This copy of Botkins doesn't take preview builds.");
    if (typeof on !== "boolean") throw new Error("Say on or off.");
    this.preview.set(on);
    if (!this.installing && this.state.status !== "restarting") {
      this.stopAuto();
      void this.check().catch(() => {});
    }
    return this.status();
  }
  /** Before the first preview goes on: a copy of the data, or no preview. */
  saveFirst(to) {
    if (!this.backup || !isPreview(to) || isPreview(this.current)) return;
    try {
      // This copy of Botkins still runs, so the preview an earlier copy was made for never did.
      this.dropSaved();
      this.saved = this.backup(this.current, to);
    } catch (error) {
      throw Object.assign(new Error("Botkins couldn't save a copy of your data first, so the preview wasn't installed: " + error.message), { said: true });
    }
  }
  /** The preview didn't go on: the copy made for it goes too. */
  dropSaved() {
    const saved = this.saved;
    this.saved = null;
    if (!saved) return;
    try {
      discardBeforePreview(saved);
    } catch (error) {
      this.log("The copy of the data in " + saved + " was not removed: " + error.message);
    }
  }
  /** Opens where the offered release is downloaded by hand. A preview taken by hand gets the same copy of the data first. */
  async openRelease(open) {
    const version = this.state.back?.version ?? (this.state.status === "available" ? this.state.latest : null);
    this.saveFirst(version);
    return open(releaseUrl(version));
  }
  /**
   * How the last install ended, while it still says something about the copy that runs: an
   * install that worked brought this version, one that failed left this version. A record of
   * anything else (a failure from before a later upgrade by hand) is old news and is not shown.
   */
  lastInstall() {
    let last = null;
    try {
      last = this.last();
    } catch {
      // A record that can't be read says nothing.
    }
    if (!last) return null;
    return (last.ok ? last.to : last.from) === this.current ? last : null;
  }
  /** fn(version) each time a check finds a version newer than any it found before. Returns a function that stops it. */
  onAvailable(fn) {
    this.watchers.add(fn);
    return () => this.watchers.delete(fn);
  }
  /** Switches installing by itself on or off. Refused on a host that has no such choice. */
  setAuto(on) {
    if (!this.auto) throw new Error("This computer doesn't install updates by itself. Install one when you choose to.");
    if (typeof on !== "boolean") throw new Error("Say on or off.");
    this.auto.set(on);
    if (on) {
      this.autoInstall();
      if (this.state.status === "idle" || this.state.status === "current" || this.state.status === "error") {
        void this.check().catch(() => {});
      }
    } else this.stopAuto();
    return this.status();
  }
  /**
   * With the choice on and a newer release this copy can install: installs it once no turn is
   * under way. A turn that is running is never cut short for an update nobody asked for just now.
   */
  autoInstall() {
    if (this.autoTimer || !this.auto?.get() || this.state.status !== "available" || !this.state.canInstall) return;
    // A release that was tried and didn't stay up is not tried again by itself: without this, a
    // bad release would be installed, put back and installed again for as long as it is the latest.
    // The person can still install it on purpose, and the next release is a new one.
    // Only that speaks against a release. An install that failed before the new version ever ran
    // (a download that broke off, a signature that couldn't be checked for want of a tool) says
    // nothing about it, and is tried again at the next check. The install job says which it was
    // (`back` in its record); the words of its message are for people and decide nothing.
    const last = this.lastInstall();
    if (last && !last.ok && last.back === true && last.to === this.state.latest) {
      if (this.skipped !== last.to) this.log("Botkins " + last.to + " was tried and put back, so it is not installed by itself again. Install it with `botkins update` when you choose to.");
      this.skipped = last.to;
      return;
    }
    const attempt = () => {
      if (!this.auto.get() || this.state.status !== "available" || !this.state.canInstall) return this.stopAuto();
      if (!this.idle()) return;
      this.stopAuto();
      this.log("Installing Botkins " + this.state.latest + " by itself (updates.auto is on).");
      this.install(undefined, { unasked: true }).catch((error) => this.log("The update was not installed: " + error.message));
    };
    this.autoTimer = setInterval(attempt, this.autoPollMs);
    this.autoTimer.unref?.();
    attempt();
  }
  stopAuto() {
    clearInterval(this.autoTimer);
    this.autoTimer = null;
  }

  check() {
    if (this.installing || this.state.status === "restarting") return Promise.resolve(this.state);
    if (!this.checking) this.checking = this.discover().finally(() => { this.checking = null; });
    return this.checking;
  }

  async discover() {
    this.state = { status: "checking", current: this.current, canInstall: false };
    const wanted = this.wantsPreview();
    try {
      const stable = await this.latest();
      const { release, note } = wanted ? await withPreview({ stable, current: this.current, files: this.files, previews: this.previews }) : { release: stable };
      const { version, assets } = release;
      const newer = semver.gt(version, this.current);
      // An older updater on Linux can neither install a preview nor update from one.
      const offer = await this.installable(version, assets, newer, isPreview(version) || isPreview(this.current) ? "preview" : undefined);
      // Switched off on a preview: the latest stable release is older, and going back to it is offered.
      const back = !wanted && this.preview && isPreview(this.current) && semver.lt(stable.version, this.current) ? await this.backOffer(stable) : null;
      // The switch was turned while this was looking: what it found answers the old choice.
      if (this.wantsPreview() !== wanted) return this.discover();
      this.state = { status: newer ? "available" : "current", current: this.current, latest: version,
        ...offer,
        ...(note && { previewNote: note }),
        ...(back && { back }) };
      if (newer && this.announced !== version) {
        this.announced = version;
        this.notify(version);
        // Whoever else wants to hear (the phone link tells the paired phones). One that fails stops nothing.
        for (const fn of this.watchers) {
          try {
            fn(version);
          } catch (error) {
            this.log("Update notice: " + error.message);
          }
        }
      }
      this.autoInstall();
      return this.state;
    } catch (error) {
      this.state = { status: "error", current: this.current, canInstall: false, message: error.message };
      throw error;
    }
  }
  /** What this copy can do with a release: { canInstall, installer?, message? }. `kind` is "preview" or "back" where a Linux updater must be newer. */
  async installable(version, assets, wanted, kind) {
    const macCompatible = [this.arch, "universal"].some((arch) => assets.includes("Botkins-" + version + "-" + arch + "-mac.zip")) && assets.includes("latest-mac.yml");
    const macBlocker = this.mac === true && wanted && macCompatible ? await this.installBlocker() : null;
    const linuxCompatible = assets.includes(this.linuxAsset(version, this.arch));
    const unitReady = this.linux === true ? await this.linuxUnitAvailable(kind) : false;
    return {
      canInstall: wanted && ((this.mac === true && macCompatible && !macBlocker) || (this.linux === true && linuxCompatible && unitReady)),
      ...(this.linux && linuxCompatible && { installer: "linux-tarball" }),
      ...(macBlocker && { message: macBlocker }),
      ...(this.linux && wanted && linuxCompatible && !unitReady && { message: (kind && this.previewUnitMissing) || this.unitMissing }),
    };
  }
  async backOffer({ version, assets }) {
    const { canInstall, message } = await this.installable(version, assets, true, "back");
    const warning = goBackWarning(this.current, version, { opensBackTo: this.opensBackTo, backup: this.backupPath() });
    return { version, canInstall, ...(message && { message }), ...(warning && { warning }) };
  }

  /**
   * @param afterTurn  A promise the restart waits for (a bot's turn that asked, a reply on its way to a phone).
   * @param options.unasked  True for an install the host starts by itself: it is given up, and
   *   tried again later, when a turn has started by the time the restart would be asked for.
   */
  install(afterTurn, { unasked = false } = {}) {
    return this.begin(afterTurn, { unasked });
  }
  /** From a preview to the latest stable release, on the person's word. The data is opened as it is. */
  goBack(afterTurn) {
    return this.begin(afterTurn, { back: true });
  }
  begin(afterTurn, { unasked = false, back = false }) {
    if (this.state.status === "restarting") return Promise.resolve(this.state);
    if (this.installing) return this.installing;
    const checked = this.check();
    this.installing = (async () => {
      const info = await checked;
      const offer = back ? info.back : info;
      if (!offer) throw new Error("There is no stable release to go back to from here.");
      if (!back && info.status === "current") return info;
      // The reason the check itself found, when it found one, is the one to say.
      if (!offer.canInstall) throw new Error(offer.message ?? (back ? "This copy can't go back by itself. Download Botkins " + offer.version + " from GitHub Releases." : this.cannotInstall ?? (this.linux ? "Linux tarball updates need a matching signed build and the Botkins systemd updater helper. Open GitHub Releases to see its downloads." : "This release has no compatible in-app installer for this copy. Open GitHub Releases to see its downloads.")));
      const version = back ? offer.version : info.latest;
      this.state = { ...info, status: "downloading", canInstall: false };
      try {
        this.saveFirst(version);
        await this.stage(version, { back });
        this.state = { ...info, status: "restarting", canInstall: false };
        // Give the tool's turn time to save its reply before the native updater closes the app.
        Promise.resolve(afterTurn).catch(() => {}).then(() => setImmediate(() => {
          // A preview the host was about to install by itself, with the switch turned off since.
          if (unasked && isPreview(version) && !this.wantsPreview()) {
            this.dropSaved();
            this.state = { status: "idle", current: this.current, canInstall: false };
            return void this.check().catch(() => {});
          }
          // Looked at again at the last moment: the check and the staging above take time, and
          // a turn that began meanwhile is not cut short for an update nobody asked for just now.
          if (unasked && (!this.auto?.get() || !this.idle())) {
            this.state = { ...info };
            return void this.autoInstall();
          }
          Promise.resolve().then(() => this.restart({ unasked, version, back })).catch(error => this.failedInstall(error));
        }));
        return this.state;
      } catch (error) {
        this.failedInstall(error);
        throw new Error(this.state.message);
      }
    })().finally(() => { this.installing = null; });
    return this.installing;
  }

  failedInstall(error) {
    this.dropSaved();
    this.state = { ...this.state, status: "error", canInstall: false, message: (error.said && error.message) || this.installFailure?.(error) || "The update could not be installed. Check your connection and GitHub access, then try again." };
  }
}

export function updateTools(updates, chat, run, task, currentTask, { catalog = false } = {}) {
  if (!catalog && (!updates || chat.helper || run?.scheduleId != null || run?.panelId || run?.taskId)) return [];
  const tool = (name, description, action, skipPermission) => defineTool(name, {
    family: "updates",
    description, skipPermission, parameters: { type: "object", properties: {}, additionalProperties: false },
    handler: async () => {
      if (!run || task.stopped || currentTask() !== task) throw new Error("This turn has ended.");
      return JSON.stringify(await action());
    },
  });
  return [
    tool("check_app_update", updates?.words?.check ?? "Check the installed Botkins version against the latest stable GitHub release.", () => updates.check(), true),
    tool("install_app_update", updates?.words?.install ?? "When the person asks to update Botkins, install its signed update and restart after this reply.", () => updates.install(task.done), false),
  ];
}
