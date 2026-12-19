import { useId, useState } from "react";
import type { ChatFiles } from "./ChatFileLink";
import { RichText } from "./RichText";
import { handoffPreview } from "./shared/messageSurfaces";

/** Expansion stays in this row and never sends an action to the other bot. */
export function HandoffBody({ text, files, plain, onToggle, history, security }: {
  text: string; files?: ChatFiles; plain?: boolean; onToggle?: () => void; history?: string; security?: string[];
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const preview = handoffPreview(text);
  const folded = !!preview && !expanded;
  return <div className="handoff-body">
    {folded && <div className="handoff-text">{preview}</div>}
    {!preview && history && text && <RichText text={text} files={files} />}
    {(preview || history) && <button type="button" className="handoff-toggle" aria-controls={id} aria-expanded={expanded}
      onClick={() => { setExpanded(!expanded); onToggle?.(); }}>
      {expanded ? "Hide details" : "Show details"}
    </button>}
    <div id={id} className="handoff-text" hidden={folded}>
      {!folded && security?.map(label => <small key={label} className="handoff-security">{label}</small>)}
      {!folded && (preview || !history) && (plain ? <span className="handoff-plain">{text}</span> : <RichText text={text} files={files} />)}
      {expanded && history && <small>History: {history}</small>}
    </div>
  </div>;
}
