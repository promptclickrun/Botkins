// Image generation: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// A call is `"images.<verb>"([...args], context)`. `handlers` are the app's own calls (desktop/images).
//
// The rules of Voice hold here too:
//  - A provider's key goes in and never comes out: `images.key` answers only whether a key is saved, and
//    its log line names the provider (desktop/terminal/coverage.mjs).
//  - A server's address is where its key goes, so setting or changing one drops the key saved for it.
//    `images.set` takes an address only with the mark `{ agreed: true }`, which says the caller showed the
//    person that and got a yes (the command line does, and then takes the key for the new address).
//  - Replacing or removing a saved key needs the same mark.
import { ControlError } from "./socket.mjs";

const bad = (message, code = "BAD_ARGUMENT") => new ControlError(message, code);
export const IMAGE_ADDRESS_NEEDS_A_YES =
  "Setting an image server's address removes the key that is saved for it: a key is for the address that it was given for. Show that to the person, and give `{ \"agreed\": true }` after the change (on the command line, `botkins images set --server <provider>=<url>`, which asks first).";
const KEYED = ["openai", "gemini", "fal", "compatible"];

export function imagesApi({ handlers }) {
  const hasKey = async (id) => (await handlers["images.settings"]()).providers?.find((p) => p.id === id)?.hasKey === true;
  return {
    /** The choice, the default shape, and each provider with what it still needs. Never a key. */
    "images.get": ([refresh]) => handlers["images.settings"](refresh === true),
    /**
     * Changes the choices: { provider?, aspect?, models?: { [id]: name | null }, servers?: { [id]: url | null },
     * foundryRoute? }. `servers` needs `options`: { agreed: true }.
     */
    async "images.set"([patch, options]) {
      if (!patch || typeof patch !== "object" || Array.isArray(patch) || !Object.keys(patch).length) throw bad("Give what to change.");
      if (patch.servers !== undefined && options?.agreed !== true) throw bad(IMAGE_ADDRESS_NEEDS_A_YES, "NEEDS_YES");
      const status = await handlers["images.set"](patch);
      return { ...status, changed: Object.keys(patch), ...(patch.servers && { addressChanged: Object.keys(patch.servers) }) };
    },
    /** Saves (a text) or removes (null) a provider's key. Replacing or removing one needs `{ agreed: true }`. */
    async "images.key"([provider, key, options]) {
      const id = typeof provider === "string" ? provider.trim().toLowerCase() : "";
      if (!KEYED.includes(id)) throw bad("A key is for one of " + KEYED.join(", ") + ".");
      if (key !== null && (typeof key !== "string" || !key.trim())) throw bad("Give the key, or null to remove it.");
      if (options?.agreed !== true && (await hasKey(id))) throw bad("Replacing or removing the " + id + " key that is saved loses the old one. That needs a yes: give `{ \"agreed\": true }` as the last argument (on the command line, `botkins images key " + id + " --yes`).", "NEEDS_YES");
      await handlers["images.setKey"](id, key);
      return { provider: id, hasKey: await hasKey(id) };
    },
    /** Makes one test picture with the chosen provider: whether it worked, or the failure in plain words. */
    "images.test": () => handlers["images.test"](),
    /** "Try again" on a chat's image item: the chat, the turn and the item. */
    "images.retry": ([chatId, runId, id]) => {
      if (![chatId, runId, id].every((value) => typeof value === "string" && value)) throw bad("Give the chat, the turn and the picture's item.");
      return handlers["images.retry"](chatId, runId, id);
    },
  };
}
