// The first run as one guided screen (design B, 2026-12-18): the route stays visible at the left
// (Provider, First bot, First chat, with the welcome art) and one focused panel at the right holds
// the step in hand. Setting up on this computer is the way in; the other ways to use Botkins here
// (pair a phone and finish there, another computer, a team, a node host) are quiet links at the foot.
//
// The steps' own screens fill the panel: src/Welcome.tsx the first, src/FirstBot.tsx the second.
// The third needs no screen: making the bot opens its chat, with a few things to try, or with
// Face, Home with the new bot on the full stage.
import type { ReactNode, Ref } from "react";
import { Check, ChevronRight } from "lucide-react";
import { isConnected, useProviders } from "./providers";
import "./firstrun.css";
import { readStartScreen } from "./startScreen";

/** The other ways to use Botkins here, as src/SetupChoice.tsx names them. */
export type OtherPath = "phone" | "computer" | "team" | "node";
const OTHERS: { id: OtherPath; label: string }[] = [
  { id: "phone", label: "Pair my phone" },
  { id: "computer", label: "Connect to another computer" },
  { id: "team", label: "Join a team" },
];
const ADVANCED_OTHERS: { id: OtherPath; label: string }[] = [
  { id: "node", label: "Set up as a node host" },
];

const STEPS = [
  { short: "Provider", title: "Connect a model provider", line: "Choose how your bots get their AI models. Your bots run on the plans you already have." },
  { short: "First bot", title: "Create your first bot", line: "Start with one of these, or write your own. You can add more later." },
  { short: "First chat", title: "Say hello", line: "Your bot's chat opens with a few things to try. Nothing else to set up." },
];
/** With Face, setup ends on Home with the new bot on the full stage (src/app.tsx). */
const FACE_STEPS = [STEPS[0], STEPS[1], { short: "Home", title: "Meet your bot", line: "Your bot takes the stage on Home. Tap it to say hello." }];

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
  /** Something under the panel (the Botkins profile sign-in). */
  extra?: ReactNode;
  /** Opens one of the other ways to use Botkins here. Left out, the foot has no links. */
  other?: (path: OtherPath) => void;
  children: ReactNode;
}) {
  const { providers } = useProviders();
  const connected = providers?.filter(isConnected) ?? [];
  // What the first step says once it is done: who is connected, in a few words.
  const signedIn = connected.length ? connected.map((p) => p.name + (p.account ? " as " + p.account : "")).join(", ") : "";
  const steps = readStartScreen() === "face" ? FACE_STEPS : STEPS;
  const open = steps[step - 1];
  return (
    <main className="firstrun" aria-labelledby={label} aria-busy={busy || undefined}>
      <div className="firstrun-card firstrun-guided">
        <aside className="firstrun-side">
          <h1 id={label} ref={titleRef} tabIndex={-1}>
            Welcome to
            <br />
            Botkins
          </h1>
          <ol className="firstrun-steps" aria-label="Setup steps">
            {steps.map((s, i) => {
              const n = i + 1;
              const state = n < step ? "done" : n === step ? "open" : "next";
              return (
                <li key={s.title} className={"firstrun-step " + state} aria-current={state === "open" ? "step" : undefined}>
                  <span className="firstrun-num" aria-hidden="true">
                    {state === "done" ? <Check size={14} strokeWidth={3} /> : n}
                  </span>
                  <span className="firstrun-step-name">
                    <span className="visually-hidden">{"Step " + n + " of " + steps.length + ": "}</span>
                    {s.short}
                    <span className="visually-hidden">{state === "done" ? ", done" : state === "open" ? ", now" : ""}</span>
                    {state === "done" && n === 1 && signedIn && <small>{signedIn}</small>}
                  </span>
                </li>
              );
            })}
          </ol>
          <img className="firstrun-art" src="./welcome.jpg" alt="" />
        </aside>
        <section className="firstrun-main">
          <header className="firstrun-panel-head">
            <h2 ref={stepRef} tabIndex={-1}>
              {open.title}
            </h2>
            <p>{open.line}</p>
          </header>
          <div className="firstrun-step-body">{children}</div>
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
        </section>
      </div>
    </main>
  );
}
