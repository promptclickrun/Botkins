// The first run as one guided screen (design B, 2026-12-18): the route stays visible at the left
// (Provider, Access, First bot, Home, with the welcome art) and one focused panel at the right holds
// the step in hand. Setting up on this computer is the way in; the other ways to use Botkins here
// (pair a phone and finish there, another computer, a team, a node host) are quiet links at the foot.
//
// The steps' own screens fill the panel: src/Welcome.tsx the first, src/DeviceAccess.tsx the second,
// src/FirstBot.tsx the third. The fourth needs no screen: Home opens with the new bot on the full stage.
import type { ReactNode, Ref } from "react";
import { Check, ChevronRight } from "lucide-react";
import { isConnected, useProviders } from "./providers";
import "./firstrun.css";
import { BrandTrio } from "./BrandBots";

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
  { short: "Access", title: "What can Botkins use here?", line: "Choose what this computer shares with your bots. Everything is optional, and you can change it in Settings › Device access." },
  { short: "First bot", title: "Create your first bot", line: "Start with one of these, or write your own. You can add more later." },
  { short: "Home", title: "Meet your bot", line: "Your bot takes the stage on Home. Tap it to say hello." },
];
/** With Face, setup ends on Home with the new bot on the full stage (src/app.tsx). */
const FACE_STEPS = [STEPS[0], STEPS[1], STEPS[2], { short: "Home", title: "Meet your bot", line: "Your bot takes the stage on Home. Tap it to say hello." }];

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
  step: 1 | 2 | 3;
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
  const open = STEPS[step - 1];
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
            {STEPS.map((s, i) => {
              const n = i + 1;
              const state = n < step ? "done" : n === step ? "open" : "next";
              return (
                <li key={s.title} className={"firstrun-step " + state} aria-current={state === "open" ? "step" : undefined}>
                  <span className="firstrun-num" aria-hidden="true">
                    {state === "done" ? <Check size={14} strokeWidth={3} /> : n}
                  </span>
                  <span className="firstrun-step-name">
                    <span className="visually-hidden">{"Step " + n + " of " + STEPS.length + ": "}</span>
                    {s.short}
                    <span className="visually-hidden">{state === "done" ? ", done" : state === "open" ? ", now" : ""}</span>
                    {state === "done" && n === 1 && signedIn && <small>{signedIn}</small>}
                  </span>
                </li>
              );
            })}
          </ol>
          <div className="firstrun-art" aria-hidden="true">
            <BrandTrio heads={["wisp", "dune", "ripple"]} size={64} />
            <BrandTrio heads={["orbit", "mallow", "clover"]} size={96} />
          </div>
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
