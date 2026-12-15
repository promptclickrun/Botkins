// `botkins marketplace`: the skills, packs and format version 3 templates a marketplace lists in
// format version 2 (desktop/catalog-v2.mjs). Install shows the same review as the window and asks at a
// terminal. With no terminal it is refused unless given `--yes --revision <commit>`, the catalog
// commit that was looked at, as `botkins plugins install` takes a plugin's revision.
import { CliError, EXIT, table, usage } from "../output.mjs";
import { confirm } from "./input.mjs";
import { INSTALL_OPTIONS, INSTALL_USAGE, installTargets, safe, shellWord } from "./tools.mjs";

const call = (context, method, ...args) => context.client.call(method, ...args);
const show = (context, text) => void context.stderr.write(text + "\n");
const one = (context, what) => {
  if (context.args.length !== 1) throw usage(what);
  return context.args[0];
};
const indent = (text, pad = "    ") => String(text).split("\n").map((line) => pad + safe(line)).join("\n");
const CADENCE_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const cadence = (c) => (c.kind === "weekly" ? "weekly on " + c.days.map((d) => CADENCE_DAYS[d]).join(", ") : c.kind) + " at " + c.time;

/** Which kind a listing id is, read from the catalog: skill, pack or template. */
async function kindOf(context, id) {
  const all = await call(context, "market.catalog");
  for (const kind of ["skills", "packs", "templates"]) if (all[kind].some((item) => item.id === id)) return kind.slice(0, -1);
  throw new CliError("No skill, pack or template has the id " + safe(id) + ". See `botkins marketplace list`.", EXIT.failed, "NOT_FOUND");
}

const skillLines = (review) => [
  "  " + safe(review.name) + " " + safe(review.source.version) + "   license " + safe(review.source.license) + "   " + review.files.length + " files, " + review.size + " bytes",
  ...(review.executable.length ? ["      executable files: " + review.executable.map(safe).join(", ")] : []),
  ...(review.listing.requires.tools.length ? ["      needs: " + review.listing.requires.tools.join(", ")] : []),
  ...(review.listing.requires.optional.length ? ["      uses when it can: " + review.listing.requires.optional.join(", ")] : []),
  ...review.listing.warnings.map((w) => "      warning: " + safe(w)),
  ...(review.update ? ["      update from " + safe(review.update.from) + ": " + ["added", "changed", "removed"].map((k) => review.update[k].length + " " + k).join(", ")] : []),
];
const pluginLines = (plugin) => [
  "  " + safe(plugin.name) + (plugin.version ? " " + safe(plugin.version) : "") + (plugin.installed ? (plugin.installed.matchesRevision === false ? "   (installed, different revision)" : "   (installed)") : ""),
  ...((plugin.contents?.mcpServers ?? []).map((s) => "      tool " + safe(s.name) + ": " + safe(s.kind === "remote" ? s.url : [s.command, ...(s.args ?? [])].join(" ")))),
  ...((plugin.contents?.hooks ?? []).map((h) => "      hook at " + safe(h.event ?? h.when) + ": " + safe(h.command))),
  ...(plugin.installed?.matchesRevision === false ? ["      warning: installed at a different revision; update it with `botkins plugins update` first."] : []),
];

function reviewText(kind, review) {
  if (kind === "skill") return ["Skill from " + safe(review.listing.marketplaceName) + " at " + review.listing.commit, ...skillLines(review), "", indent(review.text)].join("\n");
  if (kind === "pack") return ["Pack " + safe(review.name) + " " + safe(review.version) + " from " + safe(review.marketplaceName) + " at " + review.commit, safe(review.summary), "Skills:", ...review.skills.flatMap(skillLines), ...(review.plugins.length ? ["Plugins:", ...review.plugins.flatMap(pluginLines)] : [])].join("\n");
  return [
    "Template " + safe(review.name) + " " + safe(review.version) + " from " + safe(review.marketplaceName) + " at " + review.commit,
    "Role: " + safe(review.role),
    ...(review.summary ? ["About: " + safe(review.summary)] : []),
    "Instructions:", indent(review.instructions),
    ...(review.skills.length ? ["Catalog skills:", ...review.skills.flatMap(skillLines)] : []),
    ...(review.privateSkills.length ? ["Private skills:", ...review.privateSkills.flatMap((s) => ["  " + safe(s.name) + ": " + safe(s.description), indent(s.instructions, "      ")])] : []),
    ...(review.plugins.length ? ["Plugins:", ...review.plugins.flatMap(pluginLines)] : []),
    ...(review.routines.length ? ["Routines:", ...review.routines.flatMap((r) => ["  " + safe(r.name) + ": " + cadence(r.cadence) + (r.active ? ", starts on" : ", starts paused"), indent(r.instructions, "      ")])] : []),
  ].join("\n");
}

const preview = (kind) => ({ skill: "market.skillPreview", pack: "market.packPreview", template: "market.templatePreview" })[kind];

const authorName = (author) => (typeof author === "string" ? author : author?.name || author?.id || "");

function recipePreviewText(review) {
  return [
    `Recipe ${safe(review.title)} (${safe(review.id)} v${safe(review.version)})`,
    `Author: ${safe(authorName(review.author))}   License: ${safe(review.license)}   Catalog: v${review.minCatalogVersion}+`,
    ...(review.tags?.length ? [`Tags: ${review.tags.map(safe).join(", ")}`] : []),
    `Digest: ${review.sha256} (${review.bytes} bytes)`,
    ...(review.updateRequired
      ? [`Update required: ${safe(review.compatibility?.reason || "Newer A2UI catalog required.")}`]
      : []),
    "",
    safe(review.fallbackText || review.description || ""),
  ].join("\n");
}

export const marketplaceCommands = {
  marketplace: {
    summary: "Skills, packs, bot templates and A2UI recipes from the marketplaces",
    details: "Lists what each marketplace lists under skills, packs, templates and signed A2UI recipes, and installs one after showing all of it. Plugins stay under `botkins plugins`, and version 1 and 2 templates under `botkins templates`.",
    commands: {
      recipes: {
        summary: "Browse, preview, install and remove signed Marketplace A2UI recipes",
        details: "Fetches the signed Botkins Marketplace recipe catalog, verifies immutable asset digests and A2UI catalog compatibility, and installs reviewed recipes into this host's a2ui-recipes folder.",
        commands: {
          list: {
            summary: "List available and installed Marketplace A2UI recipes",
            usage: "botkins marketplace recipes list [--refresh]",
            options: {
              refresh: { type: "boolean", about: "Bypass the host cache and fetch the signed catalog again" },
            },
            async run(context) {
              const result = await call(context, "market.recipeList", { refresh: Boolean(context.options.refresh) });
              context.print(result, (all) => {
                if (!all.recipes?.length) return all.error ? `Could not load recipes: ${safe(all.error)}` : "No Marketplace recipes available.";
                const rows = all.recipes.map((r) => [
                  r.id,
                  r.version,
                  safe(authorName(r.author)),
                  r.updateRequired
                    ? "update required"
                    : r.delisted
                      ? "delisted"
                      : r.installed
                        ? (r.updateAvailable ? "update available" : "installed")
                        : "available",
                  safe(r.title).slice(0, 60),
                ]);
                return table(["ID", "VERSION", "AUTHOR", "STATE", "TITLE"], rows);
              });
            },
          },
          preview: {
            summary: "Verify and preview a Marketplace A2UI recipe without installing it",
            usage: "botkins marketplace recipes preview <id> [--version <ver>]",
            options: {
              version: { type: "string", value: "ver", about: "Specific recipe version to preview" },
            },
            async run(context) {
              const id = one(context, "Name a recipe by its id (publisher/slug) from `botkins marketplace recipes list`.");
              const version = context.options.version;
              const review = await call(context, "market.recipePreview", id, version ? { version } : undefined);
              context.print(review, (r) => recipePreviewText(r));
            },
          },
          install: {
            summary: "Install or update a reviewed Marketplace A2UI recipe on this host",
            usage: "botkins marketplace recipes install <id> [--version <ver>] [--digest <sha256>] [--yes]",
            options: {
              version: { type: "string", value: "ver", about: "Specific recipe version to install" },
              digest: { type: "string", value: "sha256", about: "The verified SHA-256 digest printed by `botkins marketplace recipes preview`" },
              yes: { type: "boolean", about: "Don't ask first. Needs --digest" },
            },
            asks: "--yes --digest",
            details: "Previews and verifies the recipe digest first, then asks to install. Non-interactive installs require `--yes --digest <sha256>` matching the exact reviewed bytes.",
            async run(context) {
              const id = one(context, "Name a recipe by its id (publisher/slug) from `botkins marketplace recipes list`.");
              const o = context.options;
              const review = await call(context, "market.recipePreview", id, o.version ? { version: o.version } : undefined);
              show(context, recipePreviewText(review));
              if (review.updateRequired || !review.reviewToken) {
                throw new CliError(review.compatibility?.reason || "Update required before installing this recipe.", EXIT.failed, "UPDATE_REQUIRED");
              }
              if (o.yes) {
                if (!o.digest) {
                  throw usage("--yes needs --digest: the verified SHA-256 from `botkins marketplace recipes preview -- " + shellWord(id, "<id>") + "`.");
                }
              } else if (!context.stdin.isTTY || context.json) {
                throw usage("Installing a recipe needs confirmation. Run `botkins marketplace recipes preview -- " + shellWord(id, "<id>") + "`, then pass `--yes --digest=<sha256>`.");
              } else if (!(await confirm(context, review.installed ? "Update this recipe on this host?" : "Install this recipe on this host?"))) {
                return EXIT.failed;
              }
              if (o.digest && String(o.digest).trim().toLowerCase() !== review.sha256) {
                throw new CliError("The recipe digest changed after you previewed it. Preview it again.", EXIT.failed, "DIGEST_CHANGED");
              }
              const result = await call(context, "market.recipeInstall", review.reviewToken);
              context.print(result, (r) =>
                r.unchanged
                  ? `Recipe ${safe(r.id)} v${safe(r.version)} is already installed with identical bytes.`
                  : `${r.status === "updated" ? "Updated" : "Installed"} recipe ${safe(r.id)} v${safe(r.version)} (${r.sha256.slice(0, 12)}).`,
              );
            },
          },
          uninstall: {
            summary: "Remove an installed Marketplace A2UI recipe from this host",
            usage: "botkins marketplace recipes uninstall <id> [--yes]",
            options: {
              yes: { type: "boolean", about: "Don't ask first" },
            },
            asks: "--yes",
            async run(context) {
              const id = one(context, "Name an installed recipe by its id (publisher/slug).");
              if (!context.options.yes) {
                if (!context.stdin.isTTY || context.json) throw usage("Removing a recipe needs `--yes` when not at a terminal.");
                if (!(await confirm(context, `Remove recipe ${safe(id)} from this host? Existing chat cards keep working.`))) return EXIT.failed;
              }
              const result = await call(context, "market.recipeUninstall", id);
              context.print(result, (r) => (r.removed ? `Removed recipe ${safe(r.id)} from this host.` : `Recipe ${safe(r.id)} was not installed.`));
            },
          },
        },
      },
      list: {
        summary: "List the skills, packs and templates",
        usage: "botkins marketplace list",
        async run(context) {
          context.print(await call(context, "market.catalog"), (all) => {
            const rows = [
              ...all.skills.map((s) => ["skill", s.id, s.version, s.installed ? (s.update ? "update" : "installed") : "", safe(s.summary).slice(0, 80)]),
              ...all.packs.map((p) => ["pack", p.id, p.version, "", safe(p.summary).slice(0, 80)]),
              ...all.templates.map((t) => ["template", t.id, t.version ?? "", "", safe(t.summary || t.role).slice(0, 80)]),
            ];
            return rows.length ? table(["KIND", "ID", "VERSION", "STATE", "SUMMARY"], rows) : "No marketplace lists skills, packs or templates.";
          });
        },
      },
      show: {
        summary: "Show everything a skill, pack or template installs",
        usage: "botkins marketplace show <id>",
        async run(context) {
          const id = one(context, "Name a listing by its id from `botkins marketplace list`.");
          const kind = await kindOf(context, id);
          context.print(await call(context, preview(kind), id), (review) => reviewText(kind, review) + "\nCatalog commit: " + (review.commit ?? review.listing?.commit));
        },
      },
      install: {
        summary: "Install a skill or pack, or make a bot from a template",
        usage: "botkins marketplace install <id>" + INSTALL_USAGE + " [--routine <name>]… [--no-routines] [--revision <commit>] [--yes]",
        options: {
          ...INSTALL_OPTIONS,
          routine: { type: "string", multiple: true, value: "name", about: "For a template: a routine to keep (all of them without it)" },
          "no-routines": { type: "boolean", about: "For a template: keep none of its routines" },
          revision: { type: "string", value: "commit", about: "The catalog commit that you looked at (`botkins marketplace show` prints it)" },
          yes: { type: "boolean", about: "Don't ask first. Needs --revision" },
        },
        asks: "--yes --revision",
        details: "Shows the whole review first and asks. With no terminal, or with --json, it needs --yes with --revision, the catalog commit that `botkins marketplace show` prints; it is refused when the catalog has moved on since.",
        async run(context) {
          const id = one(context, "Name a listing by its id from `botkins marketplace list`.");
          const o = context.options;
          const kind = await kindOf(context, id);
          const review = await call(context, preview(kind), id);
          const commit = review.commit ?? review.listing.commit;
          show(context, reviewText(kind, review));
          if (o.yes) {
            if (o.revision === undefined) throw usage("--yes needs --revision: the catalog commit that you looked at. `botkins marketplace show -- " + shellWord(id, "<its id>") + "` prints it.");
          } else if (!context.stdin.isTTY || context.json) {
            throw usage("Installing from a marketplace needs a person's yes. Look at it with `botkins marketplace show -- " + shellWord(id, "<its id>") + "`, then give `--yes --revision=<its catalog commit>`.");
          } else if (!(await confirm(context, kind === "template" ? "Make this bot?" : "Install it?"))) return EXIT.failed;
          if (o.revision !== undefined && o.revision !== commit) throw new CliError("The catalog changed after you looked at it. Look at it again.");
          if (kind === "template" && (o.bot || o["all-bots"])) throw usage("A template creates its own bot. Use --bot or --all-bots only for skills and packs.");
          const bots = kind === "template" ? undefined : await installTargets(context);
          if (kind === "skill") return void context.print(await call(context, "market.skillInstall", review.token, { ...(bots && { bots }) }), (r) => (r.conflicts?.length ? "A skill with this name is installed already: " + r.conflicts.map(safe).join(", ") : "Installed " + r.added.map(safe).join(", ") + "."));
          if (kind === "pack") return void context.print(await call(context, "market.packInstall", review.token, { commit, ...(bots && { bots }) }), (r) => (r.conflicts?.length ? "A skill with this name is installed already: " + r.conflicts.map(safe).join(", ") : "Installed " + [...r.added, ...r.plugins].map(safe).join(", ") + "."));
          const routines = o["no-routines"] ? [] : o.routine?.length ? o.routine : undefined;
          context.print(await call(context, "market.templateInstall", review.token, { commit, ...(routines && { routines }) }), (r) => "Made the bot " + safe(review.name) + " (" + r.botId + ").");
        },
      },
    },
  },
};
