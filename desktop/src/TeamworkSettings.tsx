import { Switch } from "glisse";
import type { State } from "./types";
import { BotAvatar } from "./Avatar";
import { Group, SwitchRow, errorText } from "./SettingsRows";
import "./integrations.css";

/** Settings › Teamwork: whether bots may hand part of a request to another bot, and which bots take part. */
export default function TeamworkSettings({
  state,
  on,
  change,
  fail,
}: {
  state: State;
  on: boolean;
  change: (on: boolean) => void;
  fail: (message: string) => void;
}) {
  return (
    <div className="int-section">
      <Group>
        <SwitchRow label="Bots ask each other for help" help="Includes bots on your linked computers. Each computer keeps its own tool approvals." checked={on} onChange={change} />
      </Group>
      <Group title="Who takes part">
        {state.bots.map((b) => {
          const id = "team-" + b.id;
          return (
            <div className={"set-row int-item int-bot" + (on ? "" : " off")} key={b.id}>
              <BotAvatar bot={b} size={28} />
              <div className="set-label">
                <span className="set-name" id={id}>
                  {b.name}
                </span>
              </div>
              <div className="set-control">
                <Switch
                  aria-label={b.name + " takes part"}
                  disabled={!on}
                  checked={b.teamwork !== false}
                  onCheckedChange={(checked) => void window.botkins.setBotFlags(b.id, { teamwork: checked }).catch((err) => fail(errorText(err)))}
                />
              </div>
            </div>
          );
        })}
      </Group>
    </div>
  );
}
