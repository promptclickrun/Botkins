// The GitHub Copilot plan on a fresh install: the runtime that ships with the app, nobody signed in.
//
// Nothing of the person's is used. BOTKINS_SIGNED_OUT keeps both hosts from asking for an account, and
// the named program that isn't there keeps both from starting a `copilot` of this computer's.

const env = {
  BOTKINS_PROVIDERS: "copilot,openai-api,botkins",
  BOTKINS_SIGNED_OUT: "1",
  COPILOT_CLI_PATH: "/nonexistent/copilot",
};

/** What the hosts say of Copilot alone. */
const copilot = async (h, label = "copilot", refresh = true) => {
  const list = await h.raw("providers", refresh);
  const found = list.find((provider) => provider.id === "copilot");
  h.keep(label, found);
  return found;
};

/** Reads a sign-in until it asks something of the person or ends. */
const signIn = async (h, id, options) => {
  const started = await h.try("providerSignInStart", id, options);
  if (!started?.session) return;
  let last;
  let after = 0;
  for (const end = Date.now() + 30000; Date.now() < end; ) {
    last = await h.raw("providerSignInRead", started.session, after).catch((error) => ({ error: error.message }));
    after = last.next ?? after;
    if (last.error || last.done || last.url || last.userCode) break;
    await h.sleep(200);
  }
  h.keep("sign-in reads", last);
  await h.try("providerSignInCancel", started.session);
};

/** Ignored in every scenario here: */
const IGNORE = {
  "\\.cliUpdate\\.(runtime|sdkUpdateAvailable|canUpdate)$": "the Rust host installs no runtimes: the shipped one updates with Botkins, and Settings says so",
  "sign-in reads\\.error$": "the JavaScript host asks the runtime for a kind of sign-in it no longer has and stops there; the Rust host goes on to GitHub",
};

export default [
  {
    name: "a fresh install has Copilot, not connected, with its sign-in",
    host: { env },
    ignore: IGNORE,
    async run(h) {
      await copilot(h);
      await h.try("providerCliSetup", "copilot", { action: "scan" });
      const models = await h.raw("models", { refresh: true });
      h.keep("copilot models", models.filter((model) => model.provider === "copilot"));
      const usage = await h.raw("providerUsage", { refresh: true });
      h.keep("copilot usage", (usage.providers ?? usage).filter?.((entry) => (entry.id ?? entry.provider) === "copilot") ?? usage);
    },
  },
  {
    name: "signing in goes as far as GitHub and can be given up",
    host: { env },
    ignore: IGNORE,
    async run(h) {
      await signIn(h, "copilot");
      await copilot(h, "copilot afterwards");
      await h.try("providerSignInStart", "copilot", { method: "nothing" });
    },
  },
  {
    name: "a token GitHub can't be asked about, and signing out",
    host: { env },
    ignore: IGNORE,
    async run(h) {
      await h.try("providerUseToken", "copilot", "not a token");
      await h.try("providerUseToken", "copilot", "ghp_paritynotatoken000000000000000000");
      await copilot(h, "with a pasted token");
      await h.try("signOut", "copilot");
      await copilot(h, "signed out again");
    },
  },
  {
    name: "the plan can be switched off, and a shipped runtime is not updated here",
    host: { env },
    ignore: {
      ...IGNORE,
      "updateProviderCli\\.": "the Rust host has no runtime download to start, and refuses",
    },
    async run(h) {
      await h.try("setProviderEnabled", "copilot", false);
      await copilot(h, "switched off");
      await h.try("setProviderEnabled", "copilot", true);
      await copilot(h, "switched on");
      await h.try("updateProviderCli", "copilot");
    },
  },
];
