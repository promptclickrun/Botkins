// Marketplace › Apps: the control socket's calls for the command line (desktop/terminal/control.mjs adds them).
// A call is `"apps.<verb>"([...args], context)`. Each wraps the app's own "composio.*" call
// (desktop/composio.mjs), which does the work through this computer's Composio tool and its sign-in.
// No token passes here: the answers are the apps, their accounts and the page to open.
import { ControlError } from "./socket.mjs";

const SLUG = /^[a-z0-9_]{1,64}$/;
const DEFAULT_LIMIT = 40;

export function appsApi({ workspace, handlers }) {
  const catalog = () => handlers["composio.catalog"]();
  /** An app by its slug or its name, from the list Composio publishes. */
  const app = async (ref) => {
    if (typeof ref !== "string" || !ref.trim()) throw new ControlError("Give an app's name or slug (see `botkins apps list`).", "BAD_ARGUMENT");
    const wanted = ref.trim().toLowerCase();
    const { toolkits } = await catalog();
    const found = toolkits.find((kit) => kit.slug === wanted) ?? toolkits.find((kit) => kit.name.toLowerCase() === wanted);
    if (found) return found;
    if (SLUG.test(wanted)) return { slug: wanted, name: wanted, noAuth: false };
    throw new ControlError("No app is called " + ref.trim() + ". See `botkins apps list`.", "NOT_FOUND");
  };
  const named = (toolkits, slug) => toolkits.find((kit) => kit.slug === slug)?.name ?? slug;
  /** The newest Connect card for this app in a chat (desktop/connects.mjs). One its bot took back is no longer the chat's. */
  const cardIn = (kit, chatRef) => {
    if (typeof chatRef !== "string" || !chatRef.trim()) throw new ControlError("Give the chat's id (`botkins chat list` lists them).", "BAD_ARGUMENT");
    const chat = workspace.state.chats.find((item) => item.id === chatRef.trim());
    if (!chat) throw new ControlError("There is no chat " + chatRef.trim() + ". See `botkins chat list`.", "NOT_FOUND");
    for (const run of workspace.state.runs) {
      if (run.chatId !== chat.id) continue;
      const card = run.connects?.findLast((item) => item.toolkit === kit.slug && item.status !== "withdrawn");
      if (card) return { chat, card };
    }
    throw new ControlError("That chat shows no card to connect " + kit.name + ".", "NOT_FOUND");
  };
  /** A card's state for the command line: never its page unless `page` is given. */
  const cardView = (kit, chat, state, page) => ({ slug: kit.slug, name: kit.name, chat: chat.id, card: state.card, status: state.closed ?? state.status, ...(state.note && { note: state.note }), ...(page && { page }) });

  return {
    /** The apps Composio connects, most used first: { categories, apps, total }. A search matches the name, the slug, then the description. */
    "apps.list": async ([options = {}]) => {
      const { categories, toolkits } = await catalog();
      const query = typeof options.query === "string" ? options.query.trim().toLowerCase() : "";
      const category = typeof options.category === "string" ? options.category.trim().toLowerCase() : "";
      if (category && !categories.some((entry) => entry.id === category)) throw new ControlError("There is no category " + options.category + ". These are: " + categories.map((entry) => entry.id).join(", ") + ".", "NOT_FOUND");
      const limit = Math.max(1, Math.min(2000, Number(options.limit) || DEFAULT_LIMIT));
      const base = category ? toolkits.filter((kit) => kit.categories.includes(category)) : toolkits;
      let found = base;
      if (query) {
        const starts = [];
        const names = [];
        const texts = [];
        for (const kit of base) {
          const at = (kit.name + " " + kit.slug).toLowerCase().indexOf(query);
          if (at === 0) starts.push(kit);
          else if (at > 0) names.push(kit);
          else if (kit.description.toLowerCase().includes(query)) texts.push(kit);
        }
        found = [...starts, ...names, ...texts];
      }
      return { categories, apps: found.slice(0, limit), total: found.length };
    },
    /** The apps with an active account. `known: false` when Composio's tool did not say which. */
    "apps.connected": async () => {
      const [{ toolkits }, slugs] = await Promise.all([catalog(), handlers["composio.connected"]()]);
      if (slugs === null) return { known: false, apps: [] };
      const accounts = slugs.length ? await handlers["composio.accounts"](slugs.slice(0, 50)) : {};
      // An app the tool named whose accounts can't be read is shown as connected, as the window does.
      const apps = slugs.filter((slug) => !accounts[slug] || accounts[slug].some((account) => account.status === "active")).map((slug) => ({ slug, name: named(toolkits, slug), accounts: accounts[slug] ?? [] }));
      return { known: true, apps };
    },
    /** Each named app's accounts: { <slug>: { name, accounts } }. */
    "apps.accounts": async ([refs]) => {
      const list = (Array.isArray(refs) ? refs : [refs]).filter((ref) => ref !== undefined);
      if (!list.length) throw new ControlError("Give one app or more.", "BAD_ARGUMENT");
      if (list.length > 50) throw new ControlError("Ask about 50 apps at most.", "BAD_ARGUMENT");
      const apps = await Promise.all(list.map(app));
      const accounts = await handlers["composio.accounts"](apps.map((kit) => kit.slug));
      return Object.fromEntries(apps.map((kit) => [kit.slug, { name: kit.name, accounts: accounts[kit.slug] ?? [] }]));
    },
    /**
     * Starts connecting an app: { slug, name, page, pendingId?, accounts }. The person opens the page; `apps.accounts` shows when the account is active.
     * With `{ chat }` it presses Connect on that chat's card instead: { slug, name, chat, card, status, page? }, and `apps.card` follows it.
     */
    "apps.connect": async ([ref, options = {}]) => {
      const kit = await app(ref);
      if (options?.chat !== undefined) {
        const { chat, card } = cardIn(kit, options.chat);
        const state = await handlers["composio.cardOpen"](chat.id, card.id);
        return cardView(kit, chat, state, state.url);
      }
      if (kit.noAuth) throw new ControlError(kit.name + " needs no sign-in: it is ready.", "NOT_NEEDED");
      const started = await handlers["composio.connect"](kit.slug);
      return { slug: kit.slug, name: kit.name, page: started.redirectUrl, ...(started.pendingId && { pendingId: started.pendingId }), accounts: started.accounts };
    },
    /** Where a chat's Connect card for an app stands, looked at again: { slug, name, chat, card, status, note? }. */
    "apps.card": async ([ref, chatRef]) => {
      const kit = await app(ref);
      const { chat, card } = cardIn(kit, chatRef);
      return cardView(kit, chat, await handlers["composio.cardCheck"](chat.id, card.id));
    },
    /** Presses Not now on a chat's Connect card for an app: { slug, name, chat, card, status, note? }. */
    "apps.dismiss": async ([ref, chatRef]) => {
      const kit = await app(ref);
      const { chat, card } = cardIn(kit, chatRef);
      return cardView(kit, chat, await handlers["composio.cardDismiss"](chat.id, card.id));
    },
    /** Removes one account of an app from the person's Composio account. */
    "apps.remove": async ([ref, accountId]) => {
      const kit = await app(ref);
      if (typeof accountId !== "string" || !accountId.trim()) throw new ControlError("Give the account's id (`botkins apps accounts " + kit.slug + "` lists them).", "BAD_ARGUMENT");
      await handlers["composio.removeAccount"](kit.slug, accountId.trim());
      return { slug: kit.slug, name: kit.name, removed: accountId.trim() };
    },
  };
}
