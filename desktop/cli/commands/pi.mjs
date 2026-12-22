import { usage } from "../output.mjs";
import { confirm } from "./input.mjs";
import { safe } from "./tools.mjs";

const reviewed = {
  revision: { type: "string", value: "version", about: "Exact package version you reviewed" },
  yes: { type: "boolean", about: "Confirm the action for --revision without prompting" },
};
function packageName(context) {
  if (context.args.length !== 1) throw usage("Give one Pi package name.");
  return context.args[0];
}
const status = (pkg) => safe(pkg.name) + "@" + safe(pkg.version) + " · " + (pkg.enabled ? "On" : "Off");

async function change(context, action) {
  const name = packageName(context);
  const pkg = (await context.client.call("piPackages.list")).find((row) => row.name === name);
  if (!pkg) throw usage("That Pi package isn't installed. Use botkins pi list.");
  if (action !== "disable") {
    const { revision, yes } = context.options;
    if (revision !== undefined && revision !== pkg.version) throw usage("The version changed. Review the package again.");
    const source = safe(name) + "@" + safe(pkg.version);
    context.stderr.write(source + " can run code on this computer in every Botkins chat using Pi.\n");
    if (yes && !revision)
      throw usage("--yes needs --revision <version>. Read the version with botkins pi list.");
    if (!(await confirm(context, "Turn on this version?"))) return;
  }
  const result = await context.client.call("piPackages.setEnabled", name, pkg.version, action === "enable");
  context.print(result, status);
}

export const piCommands = {
  pi: {
    summary: "Manage the Pi packages already installed in Botkins",
    commands: {
      list: {
        usage: "botkins pi list",
        summary: "List installed Pi packages and whether they are on",
        async run(context) {
          if (context.args.length) throw usage("botkins pi list");
          context.print(
            await context.client.call("piPackages.list"),
            (rows) => rows.map(status).join("\n") || "No Pi packages installed.",
          );
        },
      },
      enable: {
        usage: "botkins pi enable <package> [--revision <version>] [--yes]",
        summary: "Turn on an installed Pi package",
        asks: "--yes --revision",
        options: reviewed,
        run: (c) => change(c, "enable"),
      },
      disable: {
        usage: "botkins pi disable <package>",
        summary: "Turn off an installed Pi package",
        run: (c) => change(c, "disable"),
      },
      remove: {
        usage: "botkins pi remove <package> [--yes]",
        summary: "Uninstall a Pi package and delete its files",
        options: { yes: { type: "boolean", short: "y", about: "Don't ask first" } },
        async run(context) {
          const name = packageName(context);
          const pkg = (await context.client.call("piPackages.list")).find((row) => row.name === name);
          if (!pkg) throw usage("That Pi package isn't installed. Use botkins pi list.");
          const source = safe(name) + "@" + safe(pkg.version);
          context.stderr.write(source + " will be removed from every Botkins chat using Pi, and its files deleted.\n");
          if (!(await confirm(context, "Remove " + source + "?"))) return context.note("Not removed.");
          await context.client.call("piPackages.remove", name, pkg.version);
          context.print({ name, version: pkg.version, removed: true }, () => "Removed " + source + ".");
        },
      },
    },
  },
};
