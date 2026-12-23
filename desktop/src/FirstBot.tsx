import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, CircleAlert, LoaderCircle, Sparkles } from "lucide-react";
import BotForm from "./BotForm";
import { BotAvatar } from "./Avatar";
import { EVERYDAY_STARTERS } from "../desktop/starters.mjs";
import { FirstRunFrame, type OtherPath } from "./FirstRun";
import ProviderIcon from "./ProviderIcon";
import { useLearningSetup } from "./LearningSetup";
import type { BotTemplate, ImportableAgent, State } from "./types";
import "./settings.css";

const api = window.botkins;

/**
 * The first run's second step (src/FirstRun.tsx), shown while the workspace has no bots. It offers
 * the agents the person already has (for GitHub Copilot, the ones in ~/.copilot/agents) as bots.
 * With none, or when the person prefers to start fresh, it shows the everyday starters
 * (desktop/starters.mjs) plus Start from scratch over the Create a bot form: one fills the form in,
 * and the person can change anything before Create.
 */
export default function FirstBot({
  saved,
  remote,
  created,
  other,
  learningRevision,
}: {
  /** Opens another way to use Botkins here (another computer, a team, a node host). */
  other?: (path: OtherPath) => void;
  /** Templates the person saved or imported. */
  saved?: BotTemplate[];
  remote?: State["remote"];
  /** The owner-only learning marker of the computer learning calls reach: another device's answer moves it. */
  learningRevision?: number;
  /** The workspace has bots now. */
  created: (id?: string, after?: { setUp: boolean }) => Promise<void> | void;
}) {
  const [agents, setAgents] = useState<ImportableAgent[]>();
  const [picked, setPicked] = useState<string[]>([]);
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  // The one learning question, for the owner, until any device answers it (src/LearningSetup.tsx).
  const learning = useLearningSetup(remote, learningRevision);
  const fail = (e: unknown) =>
    setProblem((e instanceof Error ? e.message : String(e)).replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, ""));
  useEffect(() => {
    api
      .importableAgents()
      .then((list) => {
        setAgents(list);
        setPicked(list.filter((a) => !a.problem).map((a) => a.key));
      })
      // Without the list the person can still make a bot by hand.
      .catch(() => setAgents([]));
  }, []);
  const usable = agents?.filter((a) => !a.problem) ?? [];
  const form = !!agents && (creating || !usable.length);
  useEffect(() => {
    if (agents) heading.current?.focus();
  }, [!!agents, form]);

  if (!agents)
    return (
      <FirstRunFrame step={3} label="firstrun-title" busy other={other}>
        <p className="welcome-signed" role="status">
          <LoaderCircle size={15} className="spin" />
          Looking for your agents…
        </p>
      </FirstRunFrame>
    );

  if (form)
    return (
      <FirstRunFrame step={3} label="firstrun-title" stepRef={heading} other={other}>
        <div className="firstbot firstbot-card">
          {problem && (
            <div className="welcome-problem" role="alert">
              <CircleAlert size={16} />
              <span>{problem}</span>
            </div>
          )}
          {learning.node}
          <div className="firstbot-form">
            <BotForm
              firstRun={(source, pick) => (
                <div className="firstbot-starters" role="group" aria-label="Starters">
                  {EVERYDAY_STARTERS.map(s => (
                    <button key={s.id} type="button" className="firstbot-starter" aria-pressed={source === s} onClick={() => pick(source === s ? undefined : s)}>
                      <span className="firstbot-starter-head">
                        <BotAvatar look={s.look} size={56} badge={false} />
                        <strong>{s.name}</strong>
                      </span>
                      <small>{s.summary}</small>
                    </button>
                  ))}
                  <button type="button" className="firstbot-starter firstbot-starter-scratch" aria-pressed={!source} onClick={() => pick()}>
                    <span className="firstbot-starter-head">
                      <span className="firstbot-scratch-icon" aria-hidden="true"><Sparkles size={24} /></span>
                      <strong>Start from scratch</strong>
                    </span>
                    <small>Pick your own name, look and instructions.</small>
                  </button>
                </div>
              )}
              remote={remote}
              saved={saved}
              agents={agents}
              fail={fail}
              // The learning question's skip is saved before the bot is made: a failed save stops here, nothing lost.
              beforeCreate={learning.finish}
              created={async (id, after) => {
                setProblem("");
                await created(id, after);
              }}
            />
          </div>
          {usable.length > 0 && (
            <button
              className="welcome-later"
              onClick={() => {
                setProblem("");
                setCreating(false);
              }}
            >
              <ArrowLeft size={14} />
              Bring in agents I already have
            </button>
          )}
        </div>
      </FirstRunFrame>
    );

  const provider = usable[0].providerName;
  const count = picked.length;
  async function add() {
    setBusy(true);
    setProblem("");
    try {
      if (!(await learning.finish())) {
        setBusy(false);
        return;
      }
      // Bots are made in the order shown; the first one is the primary bot.
      await api.importAgents(agents!.filter((a) => picked.includes(a.key)).map((a) => a.key));
      await created();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  }
  return (
    <FirstRunFrame step={3} label="firstrun-title" stepRef={heading} other={other}>
      <div className="firstbot firstbot-card">
        {learning.node}
        <h3 className="firstbot-bring">Bring in your agents</h3>
        <p className="welcome-lede">
          Botkins found {usable.length === 1 ? "an agent" : usable.length + " agents"} you already use with {provider}. Each
          one you choose becomes a bot with the same instructions.
        </p>
        <ul className="firstbot-list" aria-label={"Your " + provider + " agents"}>
          {agents.map((a) => (
            <li key={a.key}>
              <label className={a.problem ? "disabled" : undefined}>
                <input
                  type="checkbox"
                  aria-label={a.name}
                  disabled={!!a.problem || busy}
                  checked={picked.includes(a.key)}
                  onChange={(e) => setPicked((list) => (e.target.checked ? [...list, a.key] : list.filter((k) => k !== a.key)))}
                />
                <span className="firstbot-agent">
                  <strong>{a.name}</strong>
                  <small>{a.problem ? "Can't be added. " + a.problem : a.summary || a.role}</small>
                  {a.missingModel && !a.problem && (
                    <small className="firstbot-note">
                      Its model, {a.missingModel}, isn't on your account. The bot will use your default model.
                    </small>
                  )}
                  {a.ownTools && !a.problem && (
                    <small className="firstbot-note">
                      Sets its own tools in {a.providerName}. As a bot it uses Botkins' Skills, MCP servers and approvals.
                    </small>
                  )}
                </span>
                {a.modelName && !a.problem && (
                  <span className="firstbot-model">
                    <ProviderIcon provider={a.model?.provider ?? a.provider} name={a.providerName} size={12} />
                    {a.modelName}
                  </span>
                )}
              </label>
            </li>
          ))}
        </ul>

        <div className="welcome-action">
          <button className="welcome-primary" disabled={!count || busy} onClick={() => void add()}>
            {busy ? <LoaderCircle size={16} className="spin" /> : null}
            {count === 0 ? "Choose an agent" : count === 1 ? "Add 1 bot" : "Add " + count + " bots"}
            {!busy && count > 0 && <ArrowRight size={16} />}
          </button>
          <button className="welcome-secondary" disabled={busy} onClick={() => setCreating(true)}>
            Create a new bot instead
          </button>
        </div>

        {problem && (
          <div className="welcome-problem" role="alert">
            <CircleAlert size={16} />
            <span>{problem}</span>
          </div>
        )}
        <p className="welcome-foot">Botkins copies each agent. Your {provider} files stay as they are.</p>
      </div>
    </FirstRunFrame>
  );
}
