import { useMemo, useState } from "react";
import { ArrowRight, Workflow as FlowIcon } from "lucide-react";
import { openFlow } from "./MarketAdded";
import { flowTemplates, type FlowTemplate } from "./shared/flowTemplates";
import { errorText, Group } from "./SettingsRows";
import { teamCan } from "./teamAccess";
import type { State, WorkflowInput } from "./types";

const api = window.botkins;

/** Marketplace › Flows: ready-made flows. The person picks the bot; one that still needs a choice is added paused. */
export default function MarketFlows({ state }: { state: State }) {
  const bots = useMemo(() => state.bots.filter((bot) => !bot.hidden), [state.bots]);
  const [botId, setBotId] = useState(bots[0]?.id ?? "");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [added, setAdded] = useState<{ template: string; id: string; paused: boolean }>();
  const bot = bots.find((item) => item.id === botId) ?? bots[0];
  const templates = useMemo(() => flowTemplates(bot ? [bot] : []), [bot]);
  const canCreate = teamCan(state, "workflows", "create");
  async function add(template: FlowTemplate) {
    setBusy(template.id); setError("");
    try {
      const made = await api.workflowCreate({ ...(template.build() as WorkflowInput), enabled: !template.setUp });
      setAdded({ template: template.id, id: made.id, paused: !!template.setUp });
    } catch (e) {
      setError("Couldn't add " + template.name + ". " + errorText(e));
    } finally {
      setBusy("");
    }
  }
  if (!bot) return <Group><div className="int-empty"><span className="int-empty-icon" aria-hidden="true"><FlowIcon size={20} /></span><strong>Add a bot first</strong><p>A flow needs a bot to do its work.</p></div></Group>;
  return <div className="market-flows">
    <Group footer="It starts each flow you add here. You can change the bot in the flow later.">
      <div className="set-row"><div className="set-label"><label htmlFor="flow-bot">Who runs it</label></div><div className="set-control">
        <select id="flow-bot" value={bot.id} onChange={(e) => setBotId(e.target.value)}>{bots.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select>
      </div></div>
    </Group>
    {error && <p className="set-status error-text" role="alert">{error}</p>}
    <div className="flow-cards">
      {templates.map((template) => {
        const mine = added?.template === template.id ? added : undefined;
        return <article className="flow-card" key={template.id}>
          <h3>{template.name}</h3>
          <p>{template.description}</p>
          <ol aria-label="Steps">{template.flow.map((step, i) => <li key={step}>{i > 0 && <ArrowRight size={13} aria-hidden="true" />}{step}</li>)}</ol>
          <footer>
            {mine ? <><span role="status">{mine.paused ? "Added, paused. Choose " + template.setUp + " to start it." : "Added and on."}</span><button type="button" className="set-button primary" onClick={() => openFlow(mine.id)}>Open flow</button></>
              : <><span>{template.setUp ? "You choose " + template.setUp + " first" : "Ready to use"}</span>{canCreate && <button type="button" className="set-button primary" disabled={!!busy} aria-label={"Add " + template.name} onClick={() => void add(template)}>{busy === template.id ? "Adding…" : "Add"}</button>}</>}
          </footer>
        </article>;
      })}
    </div>
  </div>;
}
