import { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, ChevronRight, CircleAlert, LoaderCircle, SquareTerminal } from "lucide-react";
import type { ReactNode } from "react";
import type { ProviderStatus } from "./types";
import ProviderIcon from "./ProviderIcon";
import { BrandTrio } from "./BrandBots";
import { FirstRunFrame, type OtherPath } from "./FirstRun";
import { ProviderCommand, ProviderTool, useProviderCli } from "./ProviderCommand";
import { offersInstall } from "./shared/providerCli";
import { SETUP_PROVIDERS, currentProviders, describe, isConnected, plainError, refreshModels, reloadProviders, signInLabel, toolName, useModelCatalog, useProviders } from "./providers";
import { PROVIDER_GROUP_COPY, splitOnboardingProviders } from "./shared/onboardingChoices";
import { chatReadiness, SETUP_PROBLEM_WORDS } from "./shared/guidedSetup";
import { ProviderKeyed } from "./ProviderKeyed";
import { Services } from "./ProviderSettings";
import { useAsk } from "./Pages";
import "./settings.css";
import "./models.css";

const api = window.botkins;
export const COPILOT_PLANS = "https://github.com/features/copilot/plans";

/**
 * A provider whose tool Botkins didn't find. The computer looks for the command first
 * ("provider-cli-setup-v1"): Get it shows only when the command is missing, and a copy that is
 * there but doesn't run offers Check again.
 */
function ToolAction({ provider: p, onFound, expanded, toggle }: { provider: ProviderStatus; onFound: () => Promise<unknown>; expanded: boolean; toggle: () => void }) {
  const cli = useProviderCli(p.id, true, "local");
  useEffect(() => {
    if (cli.scan?.state === "ready") void onFound();
  }, [cli.scan]);
  if (cli.scan === undefined)
    return cli.problem ? (
      <button className="welcome-secondary" aria-label={"Look for " + toolName(p) + " again"} onClick={() => void cli.rescan()}>
        Try again
      </button>
    ) : (
      <span className="welcome-provider-state">
        <LoaderCircle size={14} className="spin" aria-hidden="true" />
        Checking…
      </span>
    );
  if (!cli.busy && !cli.problem && offersInstall(cli.scan, p.installed))
    return (
      p.install && (
        <button className="welcome-secondary" aria-label={"Get " + toolName(p)} aria-expanded={expanded} onClick={toggle}>
          {expanded ? "Close" : "Get it"}
        </button>
      )
    );
  return (
    <button
      className="welcome-secondary"
      aria-label={"Check " + toolName(p) + " again"}
      disabled={!!cli.busy}
      onClick={() => void cli.rescan()}
    >
      {cli.busy ? "Checking…" : "Check again"}
    </button>
  );
}

function WelcomeCommand({ id, reload }: { id: string; reload: () => Promise<unknown> }) {
  const cli = useProviderCli(id, true, "local");
  return (
    <div className="welcome-command">
      <ProviderCommand cli={cli} computer="This computer" onChanged={reload} />
    </div>
  );
}

/** The GitHub mark, for Sign in with GitHub buttons (GitHub Copilot's mark). */
export function GitHubMark({ size = 16 }: { size?: number }) {
  return <ProviderIcon provider="copilot" name="GitHub" size={size} />;
}

/**
 * The frame of a screen that stands in for the whole window (a step off the first run, the welcome
 * back, the profile prompt): one card in the middle of the app's quiet ground, under three of the
 * app's own Botkins (src/BrandBots.tsx). The first run itself is src/FirstRun.tsx.
 */
export function WelcomeFrame({ label, className = "", busy, children }: { label?: string; className?: string; busy?: boolean; children: ReactNode }) {
  return (
    <main className={"welcome " + className} aria-labelledby={label} aria-busy={busy || undefined}>
      <div className="welcome-side">
        <div className="welcome-mark">
          <BrandTrio size={72} />
        </div>
        {children}
      </div>
    </main>
  );
}

/** The Botkins wordmark, drawn for light paper and for dark. */
export function WelcomeLogo() {
  return (
    <>
      <img className="welcome-logo for-light" src="./wordmark.png" alt="" />
      <img className="welcome-logo for-dark" src="./wordmark-dark.png" alt="" />
    </>
  );
}

/** Where a provider's sign-in happens, for "couldn't reach …". */
const SITES: Record<string, string> = { copilot: "GitHub", codex: "ChatGPT", claude: "Claude" };

/**
 * A plain message for a failed sign-in. `plans` offers the Copilot plans page, for a GitHub
 * Copilot sign-in only. Without a provider the message names none: no provider is assumed.
 */
export function signInError(e: unknown, provider?: Pick<ProviderStatus, "id" | "name">): { text: string; plans?: boolean; cancelled?: boolean } {
  const raw = plainError(e);
  if (/cancel|denied|declined/i.test(raw))
    return { text: "Sign-in was cancelled.", cancelled: true };
  if (!provider) {
    if (/network|ENOTFOUND|ECONN|EAI_AGAIN|timed? ?out|offline/i.test(raw)) return { text: "Couldn't reach the sign-in page. Check your connection and try again." };
    return { text: "Sign-in didn't finish. " + (raw || "Try again.") };
  }
  if (
    provider.id === "copilot" &&
    /copilot.*(access|subscription|seat|licen[cs]e|plan|entitle)|(access|subscription|seat|licen[cs]e|entitle).*copilot|not entitled|no (active )?copilot|forbidden|\b403\b/i.test(
      raw,
    )
  )
    return {
      text: "This GitHub account doesn't have GitHub Copilot. Choose a Copilot plan, including Copilot Free, and then sign in again.",
      plans: true,
    };
  if (provider.id !== "copilot" && /subscription|\bplan\b|not entitled|forbidden|\b403\b/i.test(raw))
    return { text: "This account's " + provider.name + " plan can't be used here. Check your plan, then sign in again." };
  if (/network|ENOTFOUND|ECONN|EAI_AGAIN|timed? ?out|offline/i.test(raw))
    return {
      text: "Botkins couldn't reach " + (SITES[provider.id] ?? provider.name) + ". Check your internet connection and try again.",
    };
  return { text: "Sign-in didn't finish. " + (raw || "Try again.") };
}

/**
 * A browser sign-in for one provider at a time, shared by the welcome and Settings › Model providers.
 * Each attempt has a number, so a cancelled attempt's late result is ignored.
 */
export function useProviderSignIn() {
  const [waiting, setWaiting] = useState<string>();
  const [problem, setProblem] = useState<ReturnType<typeof signInError> & { provider: string }>();
  const attempt = useRef(0);
  async function signIn(p: ProviderStatus) {
    const n = ++attempt.current;
    setProblem(undefined);
    setWaiting(p.id);
    try {
      await api.signIn(p.id);
      if (n !== attempt.current) return;
    } catch (e) {
      if (n !== attempt.current) return;
      setProblem({ ...signInError(e, p), provider: p.id });
    }
    // Also after a failure: a sign-in the person finished elsewhere still counts.
    await reloadProviders(true).catch(() => {});
    if (n === attempt.current) setWaiting(undefined);
  }
  function cancel(p: ProviderStatus) {
    attempt.current++;
    setWaiting(undefined);
    setProblem({ ...signInError(new Error("cancelled"), p), provider: p.id });
    void api.cancelSignIn(p.id).catch(() => {});
  }
  return { waiting, problem, setProblem, signIn, cancel };
}

/**
 * The full-window welcome: the first step of the first run (src/FirstRun.tsx), and the screen an
 * onboarded person sees whenever no model provider is connected.
 * ChatGPT, Claude and GitHub Copilot are always the three main choices, in that order and as
 * equals: the same row, the same button, none chosen ahead or marked as recommended, whether or
 * not the provider was switched on before. Every other provider is under More providers. Once
 * any provider is connected the screen offers its one main action: Get started.
 */
export default function Welcome({
  onboarded,
  finish,
  later,
  other,
  extra,
}: {
  /** The person has used Botkins before; the welcome is back because nothing is connected. */
  onboarded: boolean;
  /** On the first run: opens another way to use Botkins here (another computer, a team, a node host). */
  other?: (path: OtherPath) => void;
  /** On the first run: something under the steps (the Botkins profile sign-in). */
  extra?: ReactNode;
  /** Get started: marks the welcome done. */
  finish: () => Promise<void> | void;
  /** Not now: an onboarded person can open their workspace with nothing connected. */
  later?: () => void;
}) {
  const { providers, error, reload } = useProviders();
  const catalog = useModelCatalog();
  const dialogs = useAsk();
  const { waiting, problem, setProblem, signIn, cancel } = useProviderSignIn();
  /** The provider whose setup (a key, a local server, services, an install) is open in place. */
  const [open, setOpen] = useState("");
  /** The provider the person chose here. Continue follows it until they choose another. */
  const [chosen, setChosen] = useState("");
  const [setupBusy, setSetupBusy] = useState("");
  const [checking, setChecking] = useState(false);
  const [finishing, setFinishing] = useState(false);
  /** The provider being switched on. */
  const [adding, setAdding] = useState("");
  const [moreOpen, setMoreOpen] = useState(false);
  const [command, setCommand] = useState("");
  const primary = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const { subscription: main, freeOrLocal, more } = splitOnboardingProviders(providers);
  // Continue needs a chat model the computer lists, not only a connected flag or a saved key.
  const ready = chatReadiness(providers, catalog.loading ? undefined : catalog.models, chosen || undefined);
  const connected = ready.state === "ready";
  // Another provider that works, offered only as an explicit switch while the chosen one doesn't.
  const anyReady = chatReadiness(providers, catalog.loading ? undefined : catalog.models);
  const working = chosen && !connected && anyReady.state === "ready" && anyReady.provider !== chosen ? anyReady : null;
  const anyConnected = !!providers?.some(isConnected);
  const loaded = !!providers || !!error;
  // Focus lands on Get started once something is connected. Before that it rests on the title:
  // putting it on one provider's button would single that provider out.
  useEffect(() => {
    if (!loaded || waiting) return;
    (connected ? primary.current : title.current)?.focus();
  }, [loaded, connected, !!waiting]);

  /** Switches a provider on and gives back its status as it is then. */
  async function switchOn(p: ProviderStatus) {
    setChosen(p.id);
    setAdding(p.id);
    setProblem(undefined);
    try {
      await api.setProviderEnabled(p.id, true);
      await reloadProviders(true);
      return currentProviders()?.find((x) => x.id === p.id);
    } catch (e) {
      setProblem({ text: plainError(e), provider: p.id });
    } finally {
      setAdding("");
    }
  }
  /** One of the three that was switched off: one click turns it on and goes straight to its sign-in. */
  async function choose(p: ProviderStatus) {
    const now = await switchOn(p);
    if (now?.enabled && now.installed && !now.connected && !now.starting && !now.error && now.signIn === "browser") await signIn(now);
    else if (now?.enabled && !now.connected) setOpen(now.id);
  }
  /** Asks the computer for its providers and chat models again. Sends no message. */
  async function check(id?: string) {
    setChecking(true);
    setProblem(undefined);
    try {
      await refreshModels(id ? { provider: id } : undefined);
      await reloadProviders(true);
    } catch (e) {
      setProblem({ text: plainError(e), provider: id ?? "" });
    } finally {
      setChecking(false);
    }
  }
  /** Another provider, from More providers: it is switched on and its row takes the focus. */
  async function add(p: ProviderStatus) {
    const now = await switchOn(p);
    if (now) {
      if (!now.connected) setOpen(now.id);
      requestAnimationFrame(() => card.current?.querySelector<HTMLElement>(`[data-provider-row="${p.id}"]`)?.focus());
    }
  }
  const plans = () => void api.openLink(COPILOT_PLANS).catch(() => {});
  const mark = (p: ProviderStatus) => (p.id === "copilot" ? <GitHubMark size={14} /> : <ProviderIcon provider={p.id} name={p.name} size={14} />);

  function action(p: ProviderStatus) {
    // Switched off: one of the three signs in in one click; any other is added first.
    if (!p.enabled)
      return SETUP_PROVIDERS.includes(p.id) ? (
        <button className="welcome-secondary welcome-signin" disabled={!!waiting || !!adding} onClick={() => void choose(p)}>
          {mark(p)}
          {signInLabel(p)}
        </button>
      ) : (
        <button className="welcome-secondary" aria-label={"Add " + p.name} disabled={!!adding} onClick={() => void add(p)}>
          {adding === p.id ? "Adding…" : "Add"}
        </button>
      );
    if (p.starting)
      return (
        <span className="welcome-provider-state">
          <LoaderCircle size={14} className="spin" aria-hidden="true" />
          Starting…
        </span>
      );
    if (p.error)
      return (
        <button className="welcome-secondary" onClick={() => void reload(true)}>
          Try again
        </button>
      );
    if (!p.installed) return <ToolAction provider={p} onFound={() => reload(true)} expanded={open === p.id} toggle={() => {
      setChosen(p.id);
      setCommand("");
      setOpen(open === p.id ? "" : p.id);
    }} />;
    if (p.connected && (p.signIn === "browser" || modelsFor(p.id)))
      return (
        <span className="welcome-provider-state on">
          <Check size={15} aria-hidden="true" />
          Connected
        </span>
      );
    if (p.signIn === "browser")
      return waiting === p.id ? (
        <>
          <span className="welcome-provider-state">
            <LoaderCircle size={14} className="spin" aria-hidden="true" />
            Waiting…
          </span>
          <button className="welcome-secondary" onClick={() => cancel(p)}>
            Cancel
          </button>
        </>
      ) : (
        <button className="welcome-secondary welcome-signin" disabled={!!waiting || !!adding} onClick={() => { setChosen(p.id); void signIn(p); }}>
          {mark(p)}
          {signInLabel(p)}
        </button>
      );
    // A key, a local server or a provider's model services: set up here, in the row.
    if (p.signIn === "key" || p.signIn === "services" || p.connected)
      return (
        <button className="welcome-secondary" aria-expanded={open === p.id} aria-label={"Set up " + p.name} onClick={() => { setChosen(p.id); setOpen(open === p.id ? "" : p.id); }}>
          {open === p.id ? "Close" : "Set up"}
        </button>
      );
    return null;
  }
  const modelsFor = (id: string) => !catalog.loading && chatReadiness(providers, catalog.models, id).state === "ready";
  /** The setup a provider needs, open in its row: an install, a key and settings, or model services. */
  function setup(p: ProviderStatus) {
    if (open !== p.id) return null;
    const mine = chatReadiness(providers, catalog.loading ? undefined : catalog.models, p.id);
    return (
      <div className="welcome-setup" aria-label={p.name + " setup"} role="group">
        {!p.installed ? (
          <ProviderTool provider={p} hostId="local" supported available computer="This computer" windows={/Windows/i.test(navigator.userAgent)} onChanged={() => reloadProviders(true)} />
        ) : p.signIn === "key" && p.keyed ? (
          <ProviderKeyed provider={p} keyed={p.keyed} ask={dialogs.ask} busy={setupBusy} setBusy={setSetupBusy} />
        ) : p.signIn === "services" && !p.starting && !p.error ? (
          <Services provider={p} ask={dialogs.ask} />
        ) : null}
        {p.installed && (
          <div className="welcome-check">
            {mine.state === "ready" ? (
              <span className="welcome-provider-state on" role="status">
                <Check size={15} aria-hidden="true" />
                Chat model available
              </span>
            ) : mine.state === "no-models" ? (
              <span className="welcome-check-problem" role="alert">
                <CircleAlert size={15} aria-hidden="true" />
                {SETUP_PROBLEM_WORDS["no-models"].text}
              </span>
            ) : null}
            <button className="welcome-secondary" disabled={checking || !!setupBusy} onClick={() => void check(p.id)}>
              {checking ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}
              Check models
            </button>
          </div>
        )}
      </div>
    );
  }
  // The three main choices are described in the same few words, so their rows are the same.
  const about = (p: ProviderStatus) => (SETUP_PROVIDERS.includes(p.id) ? "Your " + p.name + " plan" : describe(p));
  function line(p: ProviderStatus) {
    if (!p.enabled || p.starting) return about(p);
    if (p.error) return "Botkins couldn't ask " + p.name + ". " + p.error;
    if (!p.installed) return p.message || toolName(p) + " isn't on this computer.";
    if (p.connected) return [p.account, p.plan].filter(Boolean).join(" · ") || about(p);
    return about(p);
  }
  /** One provider: its mark, its name, one line, its action, and under them what its sign-in is waiting for or why it failed. */
  function row(p: ProviderStatus) {
    const failed = problem?.provider === p.id ? problem : undefined;
    const hasCommand = p.enabled && !p.starting && !p.keyed && p.id !== "copilot" && p.signIn !== "key";
    return (
      <li key={p.id} className="welcome-provider" data-provider-row={p.id} tabIndex={-1} aria-label={p.name}>
        <span className="welcome-provider-icon" aria-hidden="true">
          <ProviderIcon provider={p.id} name={p.name} size={18} />
        </span>
        <span className="welcome-provider-text">
          <strong>{p.name}{hasCommand && (
            <button type="button" className="welcome-command-button" aria-expanded={command === p.id} aria-label={p.name + " command options"} title="Command options" onClick={() => { setOpen(""); setCommand(command === p.id ? "" : p.id); }}>
              <SquareTerminal size={14} aria-hidden="true" />
            </button>
          )}</strong>
          <small>{line(p)}</small>
        </span>
        <span className="welcome-provider-action">{action(p)}</span>
        {hasCommand && open !== p.id && command === p.id && (
          <WelcomeCommand id={p.id} reload={() => reload(true)} />
        )}
        {setup(p)}
        {waiting === p.id && (
          <p className="welcome-note" role="status">
            Your browser opened {p.id === "copilot" ? "github.com" : "a sign-in page for " + p.name}. Finish signing in there, then come back.
          </p>
        )}
        {failed && (
          <div className="welcome-problem" role="alert">
            <CircleAlert size={16} />
            <span>
              {failed.text}
              {failed.plans && p.id === "copilot" && (
                <>
                  {" "}
                  <button className="set-link" onClick={plans}>
                    See Copilot plans
                  </button>
                </>
              )}
            </span>
          </div>
        )}
      </li>
    );
  }
  // A problem that belongs to no row on the screen.
  const loose = problem && !providers?.some((p) => p.id === problem.provider) ? problem : undefined;
  // More providers opens by itself when one of them is in use, so it is never out of sight.
  const moreShown = moreOpen || more.some((p) => p.enabled);

  // The providers, what went wrong with none of them in particular, and the one way on.
  const body = (
    <>
      <section className="welcome-providers" aria-labelledby={onboarded ? "welcome-providers-title" : undefined} aria-label={onboarded ? undefined : "Model providers to connect"}>
        {onboarded && <h2 id="welcome-providers-title">{connected ? "Your model providers" : "Connect a model provider"}</h2>}
        {!loaded ? (
          <p className="welcome-provider-loading" role="status">
            <LoaderCircle size={15} className="spin" aria-hidden="true" />
            Checking your model providers…
          </p>
        ) : !providers ? (
          <div className="welcome-problem" role="alert">
            <CircleAlert size={16} />
            <span>
              Botkins couldn't check your model providers. {error}{" "}
              <button className="set-link" onClick={() => void reload(true)}>
                Try again
              </button>
            </span>
          </div>
        ) : (
          <div className="welcome-provider-groups">
            <div className="welcome-provider-group">
              <div className="welcome-group-head">
                <h3 id="welcome-group-subscription">{PROVIDER_GROUP_COPY.subscription.title}</h3>
                <p>{PROVIDER_GROUP_COPY.subscription.subtitle}</p>
              </div>
              <ul className="welcome-provider-list" aria-label="Model providers">
                {main.map(row)}
              </ul>
              {more.length > 0 && (
                <details className="welcome-more" open={moreShown} onToggle={(e) => setMoreOpen(e.currentTarget.open)}>
                  <summary>
                    <ChevronRight size={14} aria-hidden="true" />
                    More providers
                  </summary>
                  <ul className="welcome-provider-list" aria-label="More providers">
                    {more.map(row)}
                  </ul>
                </details>
              )}
            </div>
            <div className="welcome-provider-group">
              <div className="welcome-group-head">
                <h3 id="welcome-group-free-local">{PROVIDER_GROUP_COPY.freeOrLocal.title}</h3>
                <p>{PROVIDER_GROUP_COPY.freeOrLocal.subtitle}</p>
              </div>
              {freeOrLocal.length > 0 ? (
                <ul className="welcome-provider-list" aria-label="Free or local providers">
                  {freeOrLocal.map(row)}
                </ul>
              ) : (
                <p className="welcome-group-empty">
                  Run local models with Ollama, LM Studio, or another OpenAI-compatible server under More providers.
                </p>
              )}
            </div>
          </div>
        )}
      </section>

      {loose && (
        <div className="welcome-problem" role="alert">
          <CircleAlert size={16} />
          <span>{loose.text}</span>
        </div>
      )}

      {anyConnected && !connected && !open && ready.state !== "loading" && ready.state !== "starting" && (
        <div className="welcome-problem" role="alert">
          <CircleAlert size={16} />
          <span>
            {chosen ? (providers?.find((p) => p.id === chosen)?.name ?? "This provider") + ": " : ""}
            {SETUP_PROBLEM_WORDS[ready.state === "failed" ? "other" : "no-models"].text}{" "}
            <button className="set-link" disabled={checking} onClick={() => void check(chosen || undefined)}>
              Check models
            </button>
            {working && (
              <>
                {" "}
                <button className="set-link" onClick={() => setChosen(working.provider)}>
                  {"Use " + (providers?.find((p) => p.id === working.provider)?.name ?? "the working provider") + " instead"}
                </button>
              </>
            )}
          </span>
        </div>
      )}
      {dialogs.node}
      {connected && (
        <div className="welcome-action">
          <button
            ref={primary}
            className="welcome-primary"
            disabled={finishing}
            onClick={async () => {
              setFinishing(true);
              try {
                await finish();
              } catch (e) {
                setProblem({ text: plainError(e), provider: "" });
                setFinishing(false);
              }
            }}
          >
            Continue
            <ArrowRight size={16} />
          </button>
        </div>
      )}
    </>
  );

  // The first run: this is the first of its three steps.
  if (!onboarded)
    return (
      <FirstRunFrame step={1} label="welcome-title" titleRef={title} other={other} extra={extra}>
        <div className="welcome-card firstrun-providers" ref={card}>
          {body}
        </div>
      </FirstRunFrame>
    );

  return (
    <WelcomeFrame label="welcome-title">
      <div className="welcome-card" ref={card}>
        <h1 id="welcome-title" ref={title} tabIndex={-1}>
          Welcome back
        </h1>
        <p className="welcome-lede">Connect a model provider to pick up where you left off.</p>
        {body}
        <p className="welcome-foot">Your bots run on the plans you already have.</p>
        {later && !connected && !waiting && (
          <button className="welcome-later" onClick={later}>
            Not now
          </button>
        )}
      </div>
    </WelcomeFrame>
  );
}
