// The host's own settings (config.json) and updates.
import { existsSync } from "node:fs";
import { loadConfig, parseValue, read, saveConfig, SETTINGS, validate, withSetting, changed } from "../../desktop/terminal/config.mjs";
import { CliError, EXIT, table, usage } from "../output.mjs";
import { ask, confirm, edit } from "./input.mjs";
import { ownCommand } from "./install.mjs";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { goBackWarning, isPreview, latestRelease, withPreview } from "../../desktop/updates.mjs";
import { discardBeforePreview, previewBackupPath, saveBeforePreview } from "../../desktop/preview-backup.mjs";
import { serviceManager } from "../../desktop/terminal/manager.mjs";
import { applyUpdate, asOwnerOf, assetName, installLayout, notRootOwned, notRootOwnedWords, requestedMode, takeRequest, unmanaged, writeLastUpdate } from "../../desktop/terminal/update-install.mjs";
import { REQUEST } from "../../desktop/terminal/updates.mjs";

/** The preview builds switch, read with the data folder owner's rights: the root job reads it too. */
function previewSwitch(context) {
  try {
    return asOwnerOf(context.paths.root, () => loadConfig(context.paths.config).updates.preview === true);
  } catch {
    // A config that can't be read switches nothing on.
    return false;
  }
}

/** What there is to install, asked from here when no service is running to ask. */
async function askReleases(context, layout) {
  const stable = await latestRelease({ token: "" });
  const preview = previewSwitch(context);
  const { release, note } = preview
    ? await withPreview({ stable, current: context.version, files: (version) => [[assetName(version, process.platform, process.arch), "SHA256SUMS", "SHA256SUMS.asc"]] })
    : { release: stable };
  const { version, assets } = release;
  const newer = semver.gt(version, context.version);
  // The whole computer's install is updated by root, only into a folder that is root's alone: said here too, with nothing running to say it.
  const unsafe = newer && layout && serviceManager({ command: ownCommand(), env: context.env }).installed()?.scope === "system" ? notRootOwned(layout.installRoot) : null;
  const behind = !preview && !!layout && isPreview(context.version) && semver.lt(stable.version, context.version);
  let backup = null;
  try {
    backup = asOwnerOf(context.paths.root, () => previewBackupPath(context.paths.dataDir));
  } catch {
    // No data folder yet: no copy either.
  }
  const warning = behind ? goBackWarning(context.version, stable.version, { backup }) : undefined;
  return { status: newer ? "available" : "current", current: context.version, latest: version, canInstall: newer && !!layout && !unsafe && assets.includes(assetName(version, process.platform, process.arch)), ...(unsafe && { message: notRootOwnedWords(unsafe, layout.installRoot) }),
    ...(layout && { preview }), ...(backup && { backup }), ...(note && { previewNote: note }), ...(behind && { back: { version: stable.version, canInstall: !unsafe, ...(warning && { warning }) } }) };
}

/** The service's answer, or the same asked from here when no service is running. */
async function updateState(context, layout) {
  try {
    return await context.client.call("update.check");
  } catch (error) {
    if (error.code !== "NOT_RUNNING" && error.code !== "UNSUPPORTED") throw error;
    return askReleases(context, layout);
  }
}

/** `botkins update --check`, in words. */
function offered(state, layout, env) {
  const name = (version) => (isPreview(version) ? "Preview " + version : "Botkins " + version);
  const lines = [state.status === "available"
    ? name(state.latest) + " is available (this is " + state.current + ")." + (state.canInstall ? " Install it with `botkins update`." : " " + (state.message ?? (layout ? "It has no terminal host build this copy can install by itself." : unmanaged(env))))
    : "Botkins " + state.current + (isPreview(state.current) ? " is up to date." : " is the latest release.")];
  if (state.previewNote) lines.push(state.previewNote);
  if (state.back) lines.push("To go back to " + state.back.version + ": `botkins update --back`.");
  if (state.backup) lines.push("The copy of your data from before the preview is in " + state.backup + ".");
  return lines.join("\n");
}

/**
 * The config through the running service, or straight from the file when no service holds it.
 * (While the service runs it is the only one that touches the data folder's files.)
 */
async function store(context) {
  if (await context.client.running())
    return {
      live: true,
      get: () => context.client.call("config.get"),
      replace: (next) => context.client.call("config.replace", next),
    };
  return {
    live: false,
    get: async () => loadConfig(context.paths.config),
    replace: async (next) => {
      const before = loadConfig(context.paths.config);
      const saved = saveConfig(context.paths.config, next);
      return { changed: changed(before, saved), restart: [] };
    },
  };
}
const said = (result, live) => (!result.changed.length ? "Nothing changed." : "Saved: " + result.changed.join(", ") + "." + (result.restart.length ? "\n" + result.restart.join(", ") + (result.restart.length === 1 ? " takes" : " take") + " effect when the service restarts (`botkins service restart`)." : live ? "" : "\nThe service is not running: it reads this when it starts."));

export const settings = {
  config: {
    summary: "Read and change this host's settings",
    details: "Settings are in config.json in the data folder, checked whole before they are saved. Bots, chats and routines are not here: see `botkins bots` and `botkins routines`.",
    commands: {
      get: {
        summary: "Show every setting, or one",
        usage: "botkins config get [<setting>]",
        async run(context) {
          const config = await (await store(context)).get();
          const [key] = context.args;
          if (key !== undefined) {
            if (!Object.hasOwn(SETTINGS, key)) throw new CliError(key + " is not a setting. Run `botkins config get` to see them all.", EXIT.failed, "NOT_FOUND");
            const value = read(config, key);
            return void context.print(value, typeof value === "string" ? value : JSON.stringify(value));
          }
          context.print(config, () => table(["SETTING", "VALUE", "WHAT IT IS"], Object.entries(SETTINGS).map(([name, setting]) => [name, JSON.stringify(read(config, name)), setting.about + (setting.restart ? " (restart)" : "")])));
        },
      },
      set: {
        summary: "Change one setting",
        usage: "botkins config set <setting> <value>",
        details: "Examples: `botkins config set name \"Studio server\"`, `botkins config set link.port 47611`, `botkins config set link.addresses server.example.com`.",
        async run(context) {
          if (context.args.length !== 2) throw usage("Name the setting and its new value.");
          const [key, raw] = context.args;
          const config = await store(context);
          let next;
          try {
            next = withSetting(await config.get(), key, parseValue(key, raw));
          } catch (error) {
            throw new CliError(error.message, EXIT.failed, "INVALID_CONFIG");
          }
          const result = await config.replace(next);
          context.print({ ...result, value: read(next, key) }, said(result, config.live));
        },
      },
      edit: {
        summary: "Open the settings in your editor",
        usage: "botkins config edit",
        details: "Uses $VISUAL, then $EDITOR, then vi. What you save is checked before it is used: a mistake is shown with its line, and nothing changes until the file is right.",
        async run(context) {
          if (!context.stdin.isTTY || context.json) throw usage("`botkins config edit` needs a terminal. Use `botkins config set` in a script.");
          const config = await store(context);
          let text = JSON.stringify(await config.get(), null, 2) + "\n";
          for (;;) {
            text = edit(context, text, "config.json");
            let problems;
            let parsed;
            try {
              parsed = JSON.parse(text);
              ({ problems } = validate(parsed));
            } catch (error) {
              problems = ["The file is not JSON: " + error.message];
            }
            if (!problems.length) {
              const result = await config.replace(parsed);
              return void context.print(result, said(result, config.live));
            }
            context.stderr.write("The settings were not saved:\n  " + problems.join("\n  ") + "\n");
            if (!/^(y(es)?|)$/i.test((await ask(context, "Edit again? [Y/n] ")).trim())) return EXIT.failed;
          }
        },
      },
      path: {
        summary: "Print where the config file is",
        usage: "botkins config path",
        async run(context) {
          context.print({ path: context.paths.config, exists: existsSync(context.paths.config) }, context.paths.config);
        },
      },
    },
  },
  update: {
    summary: "Install the latest signed release",
    usage: "botkins update [--check | --apply] [--back [--yes]]",
    options: { check: { type: "boolean", about: "Only say whether there is a newer release" }, apply: { type: "boolean", about: "Install now, in this process (what the service's own update job runs)" }, back: { type: "boolean", about: "From a preview build, go back to the latest stable release" }, yes: { type: "boolean", about: "Don't ask first. For --back" } },
    details: "An update is taken only from the project's own releases, and only when its checksums carry the Botkins release key's signature (GnuPG checks it). The new version is unpacked beside the old one and the service restarts on it; if it doesn't stay up, the old one is put back. For the whole computer's service, run it as root (with sudo). Preview builds: `botkins config set updates.preview on`. Before the first one, a copy of your data is saved. `--back` opens your data as it is now and restores no copy.",
    async run(context) {
      const entry = fileURLToPath(new URL("../botkins.mjs", import.meta.url));
      const layout = installLayout(entry);
      if (context.options.check) {
        const state = await updateState(context, layout);
        context.print(state, offered(state, layout, context.env));
        return;
      }
      const manager = serviceManager({ command: ownCommand(), env: context.env });
      const installed = manager.installed();
      // The service's job has no --back of its own: the request says which was asked for.
      const back = context.options.back === true || (context.options.apply === true && requestedMode(context.paths.root, REQUEST) === "back");
      // The service's request is taken up: left there, the watch would start this job again. This
      // is the one thing the root job does in the data folder, and it does it as that folder's owner.
      if (context.options.apply) takeRequest(context.paths.root, REQUEST);
      // Asked by a person: what can't be promised is said before the yes.
      if (back && !context.options.apply) {
        const state = await updateState(context, layout);
        if (!state.back) throw new CliError(state.preview ? "Switch preview builds off first: botkins config set updates.preview off." : "There is no stable release to go back to from Botkins " + state.current + ".", EXIT.failed, "NO_WAY_BACK");
        if (state.back.warning) context.note(state.back.warning);
        if (!(await confirm(context, "Go back to Botkins " + state.back.version + "?"))) return EXIT.failed;
      }
      if (installed?.scope === "system" && process.getuid?.() !== 0) {
        // Not root: the service is asked, and its own root job does the installing.
        const state = await context.client.call(back ? "update.back" : "update.install");
        return void context.print(state, state.status === "current" && !back ? "Botkins " + state.current + " is the latest release." : "Botkins " + (back ? state.back?.version ?? state.latest : state.latest) + " is being installed by the service's update job. `botkins status` shows the new version once it has restarted.");
      }
      let result;
      try {
        const preview = { on: previewSwitch(context), save: (from, to) => asOwnerOf(context.paths.root, () => saveBeforePreview({ dataDir: context.paths.dataDir, files: [context.paths.config], from, to })), discard: (path) => asOwnerOf(context.paths.root, () => discardBeforePreview(path)) };
        // How it ends is left beside the versions, where the service reads it when it is back, for a phone that asked and for `botkins status`.
        result = await applyUpdate({ entry, env: context.env, manager: installed ? manager : undefined, preview, back, say: (line) => context.note(line), report: (record) => void (layout && writeLastUpdate(layout.installRoot, record)) });
      } catch (error) {
        throw new CliError(error.message, EXIT.failed, error.code);
      }
      context.print(result, result.status === "current" ? "Botkins " + result.current + " is the latest release." : "Botkins " + result.current + " is installed (it was " + result.previous + ")." + (installed ? " The service is running on it." : " Restart `botkins serve` to use it.") + (result.note ? "\n" + result.note : ""));
    },
  },
};
