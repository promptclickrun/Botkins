// Image generation: the commands (cli/commands/index.mjs adds them). Settings › Advanced › Image
// generation in the window, and on the phone.
//
// The rules of the command line hold here (desktop/AGENTS.md):
//  - A key is never a word on the command line, and never printed. It comes from standard input or a
//    hidden question. `images show` says whether a key is saved.
//  - A server's address is where its key goes, so setting one removes the key saved for it: the command
//    says so first and asks (`--yes` with no terminal).
//  - Replacing or removing a saved key asks first.
import { EXIT, usage } from "../output.mjs";
import { confirm, secret } from "./input.mjs";
import { safe } from "./tools.mjs";

const YES = { yes: { type: "boolean", about: "Do not ask first" } };
const PROVIDERS = ["openai", "chatgpt", "foundry", "gemini", "fal", "compatible", "a1111", "comfyui"];
const KEYED = ["openai", "gemini", "fal", "compatible"];
const SERVERS = ["compatible", "a1111", "comfyui"];
const ASPECTS = ["1:1", "3:2", "2:3", "16:9", "9:16"];
const list = (words) => words.join(", ");

function statusText(status) {
  const lines = [
    "Makes pictures: " + (status.provider ? safe(status.providers.find((p) => p.id === status.provider)?.name ?? status.provider) : "nothing chosen") + (status.ready ? "" : " (not ready: " + safe(status.needs ?? "") + ")"),
    "Default shape: " + status.aspect,
    "",
  ];
  for (const p of status.providers) {
    const facts = [p.model ? "model " + safe(p.model) : null, p.server !== undefined ? "address " + safe(p.server || p.serverDefault || "none") : null, p.hasKey !== undefined ? (p.hasKey ? "key set" : "no key") : null].filter(Boolean);
    lines.push("  " + p.id.padEnd(11) + (p.ready ? "ready" : "needs: " + safe(p.needs ?? "")) + (facts.length ? "   " + facts.join(", ") : ""));
  }
  return lines.join("\n");
}

/** `--model openai=gpt-image-2` and `--server a1111=http://…`: a provider and a value ("" clears it). */
function pairs(values, allowed, what) {
  const out = {};
  for (const value of [].concat(values ?? [])) {
    const at = String(value).indexOf("=");
    const id = at > 0 ? String(value).slice(0, at).trim().toLowerCase() : "";
    if (!allowed.includes(id)) throw usage("--" + what + " is <provider>=<" + what + ">, for one of " + list(allowed) + ".");
    const text = String(value).slice(at + 1).trim();
    out[id] = text === "" ? null : text;
  }
  return out;
}

const imagesGroup = {
  summary: "Image generation: which provider makes pictures, its key, and a test picture",
  details: "Bots make pictures with the generate_image tool, on the provider chosen here. Keys are kept in the credential vault and never shown. Azure Foundry uses the Azure Foundry model provider's endpoint and key; the ChatGPT subscription uses the Codex sign-in (`botkins providers login codex`).",
  commands: {
    show: {
      summary: "Show which provider makes pictures and what each one still needs",
      usage: "botkins images show [--refresh]",
      options: { refresh: { type: "boolean", about: "Ask Codex again whether it is signed in" } },
      async run(context) {
        if (context.args.length) throw usage("`images show` takes no words.");
        context.print(await context.client.call("images.get", context.options.refresh === true), statusText);
      },
    },
    set: {
      summary: "Choose the provider, its model, the default shape or a server's address",
      usage: "botkins images set [--provider <provider>|none] [--aspect <shape>] [--model <provider>=<model>] [--server <provider>=<url>] [--azure-route auto|images|mai] [--yes]",
      options: {
        provider: { type: "string", value: "provider", about: "Who makes pictures: " + list(PROVIDERS) + ", or none" },
        aspect: { type: "string", value: "shape", about: "The default shape: " + list(ASPECTS) },
        model: { type: "string", value: "provider=model", multiple: true, about: "A provider's model (for Azure Foundry, the deployment's name). An empty model clears it" },
        server: { type: "string", value: "provider=url", multiple: true, about: "The address of " + list(SERVERS) + ". An empty address clears it" },
        "azure-route": { type: "string", value: "route", about: "How Azure deployments are called: auto, images (GPT Image and FLUX) or mai (MAI image models)" },
        ...YES,
      },
      details: "Only what you name changes. A server's key is for the address it was given for, so setting or changing an address removes the key saved for that server: the command asks first (--yes when there is no terminal), and `botkins images key compatible` gives the new one.",
      async run(context) {
        if (context.args.length) throw usage("`images set` takes options only. `botkins help images set` lists them.");
        const o = context.options;
        const patch = {};
        if (o.provider !== undefined) {
          const word = String(o.provider).trim().toLowerCase();
          if (word !== "none" && !PROVIDERS.includes(word)) throw usage("--provider is one of " + list(PROVIDERS) + ", or none.");
          patch.provider = word === "none" ? null : word;
        }
        if (o.aspect !== undefined) {
          if (!ASPECTS.includes(String(o.aspect))) throw usage("--aspect is one of " + list(ASPECTS) + ".");
          patch.aspect = String(o.aspect);
        }
        if (o.model !== undefined) patch.models = pairs(o.model, PROVIDERS.filter((id) => id !== "chatgpt"), "model");
        if (o.server !== undefined) patch.servers = pairs(o.server, SERVERS, "server");
        if (o["azure-route"] !== undefined) {
          if (!["auto", "images", "mai"].includes(String(o["azure-route"]))) throw usage("--azure-route is auto, images or mai.");
          patch.foundryRoute = String(o["azure-route"]);
        }
        if (!Object.keys(patch).length) throw usage("Say what to change. `botkins help images set` lists the options.");
        let options;
        if (patch.servers) {
          const keyed = Object.keys(patch.servers).filter((id) => KEYED.includes(id));
          if (keyed.length && !(await confirm(context, "Setting the address of " + list(keyed) + " removes the key saved for it. Go on?"))) return EXIT.failed;
          options = { agreed: true };
        }
        context.print(await context.client.call("images.set", patch, ...(options ? [options] : [])), (status) => "Saved.\n\n" + statusText(status));
      },
    },
    key: {
      summary: "Save, replace or remove a provider's key",
      usage: "botkins images key <provider> [--remove] [--yes]",
      arguments: [{ name: "provider", required: true }],
      options: { remove: { type: "boolean", about: "Remove the saved key" }, ...YES },
      details: "The key is typed without being shown, or read from standard input (`echo \"$KEY\" | botkins images key openai`). It is never a word on the command line, never printed and never in the log: the log names the provider only. The providers: " + list(KEYED) + ". Azure Foundry's key is the Azure Foundry model provider's (`botkins providers login foundry`); the ChatGPT subscription has none.",
      async run(context) {
        if (context.args.length !== 1) throw usage("Name the provider: " + list(KEYED) + ".");
        const id = String(context.args[0]).trim().toLowerCase();
        if (!KEYED.includes(id)) throw usage("A key is for one of " + list(KEYED) + ".");
        const has = (await context.client.call("images.get")).providers?.find((p) => p.id === id)?.hasKey === true;
        let key = null;
        if (context.options.remove) {
          if (!has) return void context.print({ provider: id, hasKey: false }, () => "There is no " + id + " key to remove.");
          if (!(await confirm(context, "Remove the " + id + " key?"))) return EXIT.failed;
        } else {
          if (has && !(await confirm(context, "Replace the " + id + " key?"))) return EXIT.failed;
          key = await secret(context, "The " + id + " key (not shown): ");
        }
        const done = await context.client.call("images.key", id, key, ...(has ? [{ agreed: true }] : []));
        context.print(done, (now) => (now.hasKey ? "Saved the " + id + " key." : "Removed the " + id + " key."));
      },
    },
    test: {
      summary: "Make one test picture with the chosen provider and say how it went",
      usage: "botkins images test",
      details: "The picture is not saved and not printed (with --json its base64 is in the answer when it is small).",
      async run(context) {
        if (context.args.length) throw usage("`images test` takes no words.");
        const result = await context.client.call("images.test");
        context.print(result, (r) =>
          r.ok
            ? "Made a test picture with " + safe(r.provider) + (r.model ? " (" + safe(r.model) + ")" : "") + " in " + Math.round(r.ms / 100) / 10 + " s" + (r.image?.width ? ", " + r.image.width + "×" + r.image.height : "") + "."
            : "It didn't work: " + safe(r.failure.message) + (r.failure.detail ? "\nThe provider said: " + safe(r.failure.detail) : ""),
        );
        return result.ok ? undefined : EXIT.failed;
      },
    },
    retry: {
      summary: "Make a chat's picture again, in the same place (its Try again)",
      usage: "botkins images retry <chat> <turn> <item>",
      arguments: [{ name: "chat", required: true }, { name: "turn", required: true }, { name: "item", required: true }],
      details: "The chat's id, the turn's (run's) id and the picture item's id, as `botkins chats get --json` shows them under the run's `images`.",
      async run(context) {
        if (context.args.length !== 3) throw usage("Give the chat, the turn and the picture's item.");
        const [chat, run, item] = context.args.map(String);
        context.print(await context.client.call("images.retry", chat, run, item), () => "Making it again.");
      },
    },
  },
};

export const imagesCommands = { images: imagesGroup };
