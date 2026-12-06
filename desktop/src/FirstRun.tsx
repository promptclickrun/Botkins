// The first run as one screen of three steps (the owner's, 2026-11-28; the Botkins desktop redesign
// canvas): connect a model provider, create your first bot, say hello. The step in hand is open, the
// ones before it are ticked and the ones after wait their turn, so a new person sees the whole way
// from the first moment and how short it is. Setting up on this computer is the way in; the other
// ways to use Botkins here (another computer, a team, a node host) are quiet links at the foot.
//
// The steps' own screens fill the open step: src/Welcome.tsx the first, src/FirstBot.tsx the
// second. The third needs no screen: making the bot opens its chat, with a few things to try.
import type { ReactNode, Ref } from "react";
import { Check, ChevronRight } from "lucide-react";
import { BrandTrio } from "./BrandBots";
import { isConnected, useProviders } from "./providers";
import "./firstrun.css";

/** The other ways to use Botkins here, as src/SetupChoice.tsx names them. */
export type OtherPath = "computer" | "team" | "node";
const OTHERS: { id: OtherPath; label: string }[] = [
  { id: "computer", label: "Connect to another computer" },
  { id: "team", label: "Join a team" },
];
const ADVANCED_OTHERS: { id: OtherPath; label: string }[] = [
  { id: "node", label: "Set up as a node host" },
];

const STEPS = [
  { title: "Connect a model provider", line: "Your bots run on the plans you already have." },
  { title: "Create your first bot", line: "Start with one of these, or write your own. You can add more later." },
  { title: "Say hello", line: "Your bot's chat opens with a few things to try. Nothing else to set up." },
];

export function FirstRunFrame({
  step,
  label,
  titleRef,
  stepRef,
  busy,
  extra,
  other,
  children,
}: {
  /** The open step, counted from 1. */
  step: 1 | 2;
  /** The id of the screen's title. */
  label: string;
  /** Where focus rests: the screen's title, or the open step's. */
  titleRef?: Ref<HTMLHeadingElement>;
  stepRef?: Ref<HTMLHeadingElement>;
  busy?: boolean;
  /** Something between the steps and the foot (the Botkins profile sign-in). */
  extra?: ReactNode;
  /** Opens one of the other ways to use Botkins here. Left out, the foot has no links. */
  other?: (path: OtherPath) => void;
  children: ReactNode;
}) {
  const { providers } = useProviders();
  const connected = providers?.filter(isConnected) ?? [];
  // What the first step says once it is done: who is connected, in a few words.
  const signedIn = connected.length
    ? "Connected to " + connected.map((p) => p.name + (p.account ? " as " + p.account : "")).join(", ") + ". "
    : "";
  return (
    <main className="firstrun" aria-labelledby={label} aria-busy={busy || undefined}>
      <div className="firstrun-card">
        <header className="firstrun-head">
          <BrandTrio />
          <div>
            <h1 id={label} ref={titleRef} tabIndex={-1}>
              Welcome to Botkins
            </h1>
            <p>AI bots, each with its own role. Three steps to your first chat.</p>
          </div>
        </header>
        <ol className="firstrun-steps">
          {STEPS.map((s, i) => {
            const n = i + 1;
            const state = n < step ? "done" : n === step ? "open" : "next";
            return (
              <li key={s.title} className={"firstrun-step " + state} aria-current={state === "open" ? "step" : undefined}>
                <div className="firstrun-step-head">
                  <span className="firstrun-num" aria-hidden="true">
                    {state === "done" ? <Check size={15} strokeWidth={3} /> : n}
                  </span>
                  <div>
                    <span className="visually-hidden">{"Step " + n + " of " + STEPS.length + (state === "done" ? ", done" : state === "open" ? ", now" : "") + "."}</span>
                    <h2 ref={state === "open" ? stepRef : undefined} tabIndex={state === "open" ? -1 : undefined}>
                      {s.title}
                    </h2>
                    <p>{state === "done" && n === 1 ? signedIn + s.line : s.line}</p>
                  </div>
                </div>
                {state === "open" && <div className="firstrun-step-body">{children}</div>}
              </li>
            );
          })}
        </ol>
        {extra}
        {other && (
          <footer className="firstrun-foot">
            <span>Using Botkins another way?</span>
            {OTHERS.map((o) => (
              <button key={o.id} type="button" className="firstrun-other" onClick={() => other(o.id)}>
                {o.label}
              </button>
            ))}
            <details className="firstrun-advanced">
              <summary>
                <ChevronRight size={13} aria-hidden="true" />
                Advanced setup
              </summary>
              <span className="firstrun-advanced-links">
                {ADVANCED_OTHERS.map((o) => (
                  <button key={o.id} type="button" className="firstrun-other" onClick={() => other(o.id)}>
                    {o.label}
                  </button>
                ))}
              </span>
            </details>
          </footer>
        )}
      </div>
    </main>
  );
}
