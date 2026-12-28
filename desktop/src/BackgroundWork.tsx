// The pill under the face for what runs in the background of a chat, and the panel it opens: each
// command and subagent with what it does, how long, and Stop (backgroundOf in shared/childWork.ts).
// It is there for as long as something runs, whether or not the bot is replying.
import { Bot as BotIcon, ChevronRight, SquareTerminal } from "lucide-react";
import { useEffect } from "react";
import { PillPanel } from "./ChatUpdates";
import { Elapsed, useStopWorker } from "./ChildWork";
import { backgroundLine, kindWords, statusWords, stateOf, workerTitle, type ChildWorkRow } from "./shared/childWork";
import "./backgroundWork.css";

export function BackgroundPill({ label, open, toggle }: { label: string; open: boolean; toggle: () => void }) {
  return (
    <button type="button" className="face-background" aria-haspopup="dialog" aria-expanded={open} onClick={toggle}>
      <i aria-hidden="true" />
      {label}
    </button>
  );
}

function BackgroundRow({ row, open, stop, stopping }: { row: ChildWorkRow; open?: () => void; stop?: () => void; stopping: boolean }) {
  const Icon = row.kind === "command" ? SquareTerminal : BotIcon;
  const waits = row.status === "waiting";
  const said = (
    <>
      <span className="update-mark" aria-hidden="true"><Icon size={15} /></span>
      <span className="update-text">
        <strong>{workerTitle(row)}</strong>
        <small>
          <span className="visually-hidden">{kindWords(row)}, </span>
          <span className={waits ? "waits" : undefined}>{statusWords[stateOf(row)]}</span>
          {" · "}
          <Elapsed row={row} />
        </small>
        <span className={row.kind === "command" && !waits ? "command" : undefined}>{backgroundLine(row)}</span>
      </span>
      {open && <ChevronRight size={16} aria-hidden="true" />}
    </>
  );
  return (
    <li className="background-row">
      {open ? <button type="button" className="update-row" title={backgroundLine(row)} onClick={open}>{said}</button> : <div className="update-row">{said}</div>}
      {stop && (
        <button type="button" className="background-stop" aria-label={"Stop " + workerTitle(row)} disabled={stopping} onClick={stop}>
          {stopping ? "Stopping…" : "Stop"}
        </button>
      )}
    </li>
  );
}

export function BackgroundPanel({ rows, botName, canStop, opener, close }: {
  rows: readonly ChildWorkRow[];
  /** Whose helpers these are. */
  botName: string;
  canStop: boolean;
  /** Opens one's own page, when there is one here. */
  opener: (row: ChildWorkRow) => (() => void) | undefined;
  close: () => void;
}) {
  const { stop, node, error, stopping } = useStopWorker();
  const over = !rows.length;
  // The last one ended: its pill is gone, and so is this.
  useEffect(() => {
    if (over) close();
  }, [over]);
  if (over) return null;
  return (
    <>
      <PillPanel open title="In the background" close={close}>
        {error && <p role="alert" className="cw-error">{error}</p>}
        <ul className="update-list">
          {rows.map((row) => (
            <BackgroundRow key={row.id} row={row} open={opener(row)} stopping={stopping === row.id} stop={canStop && row.stoppable ? () => void stop(row, botName) : undefined} />
          ))}
        </ul>
      </PillPanel>
      {node}
    </>
  );
}
