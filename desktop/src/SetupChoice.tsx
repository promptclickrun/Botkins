// The other ways to use Botkins on a computer, off the first run's foot (src/FirstRun.tsx): use
// another computer's Botkins, join a team, or set this one up as a node host. Each finishes setup
// here. Setting up on this computer is the first run itself (src/Welcome.tsx, then src/FirstBot.tsx).
import { useEffect, useRef, useState } from "react";
import { ArrowLeft, CircleAlert } from "lucide-react";
import { WelcomeFrame } from "./Welcome";
import { PairForm, TeamJoin } from "./RemoteHosts";
import { errorText } from "./SettingsRows";
import "./settings.css";
import "./remotehosts.css";
import type { State } from "./types";
import type { OtherPath } from "./FirstRun";
import { ProfileSetupInline } from "./ProfileSettings";
import PhoneSettings from "./PhoneSettings";

const api = window.botkins;

export type SetupPath = OtherPath;
const FOOT = "You can change this later in Settings › Computers and teams or Settings › Node host.";

/** The step's Back button, at the top of its card. */
function SetupBack({ back }: { back: () => void }) {
  return (
    <button type="button" className="welcome-later welcome-back" onClick={back}>
      <ArrowLeft size={14} aria-hidden="true" />
      Back
    </button>
  );
}

/**
 * The end of the other-computer and team steps: `done` uses that computer (or team) and marks the
 * first run finished, so the window opens on its bots. A failure is kept in `problem` for the step to show.
 */
function useFinish() {
  const [problem, setProblem] = useState("");
  const done = async (hostId: string) => {
    setProblem("");
    try {
      await api.useRemoteHost(hostId);
      await api.setPreferences({ onboarded: true });
    } catch (e) {
      setProblem(errorText(e));
      throw e;
    }
  };
  return { problem, done };
}

function Problem({ text }: { text: string }) {
  return text ? (
    <div className="welcome-problem" role="alert">
      <CircleAlert size={16} />
      <span>{text}</span>
    </div>
  ) : null;
}

/**
 * Pair my phone, before any provider is connected: phone access and the pairing code, as in
 * Settings › Phone. The phone can then finish setup (a provider, the first bot); once this computer
 * has a bot and a connected provider, the first run ends here by itself.
 */
export function SetupPhone({ back, state }: { back: () => void; state: State }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <WelcomeFrame label="setup-phone-title">
      <div className="welcome-card setup-card">
        <SetupBack back={back} />
        <h1 id="setup-phone-title" ref={title} tabIndex={-1}>
          Pair my phone
        </h1>
        <p className="welcome-lede">Turn on phone access to see the QR code and the pairing code. You can finish setup from your phone.</p>
        <div className="setup-step">
          <PhoneSettings state={state} />
        </div>
        <p className="welcome-foot">You can change this later in Settings › Phone.</p>
      </div>
    </WelcomeFrame>
  );
}

/** Connect to another computer: its pairing link (or address and code), then the window uses it. */
export function SetupConnect({ back }: { back: () => void }) {
  const { problem, done } = useFinish();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <WelcomeFrame label="setup-connect-title">
      <div className="welcome-card setup-card">
        <SetupBack back={back} />
        <h1 id="setup-connect-title" ref={title} tabIndex={-1}>
          Connect to another computer
        </h1>
        <p className="welcome-lede">Use the bots and chats on another computer or a server from this window.</p>
        <div className="setup-step">
          <PairForm
            paired={async (host) => {
              // The pairing is kept even if using it fails: it is listed in Settings › Computers and teams.
              await done(host.id).catch(() => {});
            }}
          />
        </div>
        <Problem text={problem} />
        <p className="welcome-foot">{FOOT}</p>
      </div>
    </WelcomeFrame>
  );
}

/** Join a team: the invite code or link, the owner's approval, then the window uses the team. */
export function SetupTeam({ back, initialJoin }: { back: () => void; initialJoin?: string }) {
  const { problem, done } = useFinish();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <WelcomeFrame label="setup-team-title">
      <div className="welcome-card setup-card">
        <SetupBack back={back} />
        <h1 id="setup-team-title" ref={title} tabIndex={-1}>
          Join a team
        </h1>
        <p className="welcome-lede">Use a team's bots with the invite code its owner sent you. The owner approves the request.</p>
        <div className="setup-step">
          <TeamJoin initialJoin={initialJoin} approved={(id) => void done(id).catch(() => {})} />
        </div>
        <Problem text={problem} />
        <p className="welcome-foot">{FOOT}</p>
      </div>
    </WelcomeFrame>
  );
}

/** Set up as a node host: pick a name for this computer and finish setup without creating a bot. */
export function SetupNode({ back, state, finish }: { back: () => void; state: State; finish: () => Promise<void> }) {
  const [name, setName] = useState(state.nodeHost?.name || "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem("");
    try {
      await api.nodeSetup({ name: name.trim() || undefined });
      await finish();
    } catch (err) {
      setProblem(errorText(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <WelcomeFrame label="setup-node-title">
      <div className="welcome-card setup-card">
        <SetupBack back={back} />
        <h1 id="setup-node-title" ref={title} tabIndex={-1}>
          Set Up as Node Host
        </h1>
        <ProfileSetupInline state={state} />
        <p className="welcome-lede">
          Run this computer as a node host in your profile. Your other computers can list files in folders you share here, with your approval on first use.
        </p>
        <form className="setup-step" onSubmit={submit}>
          <label className="set-label" htmlFor="setup-node-name" style={{ display: "grid", gap: 6, marginBottom: 12 }}>
            <span>Node name</span>
            <input
              id="setup-node-name"
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Build Mac or Home Server"
              disabled={busy}
            />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Setting up…" : "Set Up as Node Host"}
          </button>
        </form>
        <Problem text={problem} />
        <p className="welcome-foot">{FOOT}</p>
      </div>
    </WelcomeFrame>
  );
}
