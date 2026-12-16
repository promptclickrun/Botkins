import { memo, useContext, useState } from "react";
import { Plus, SlidersHorizontal, Video } from "lucide-react";
import A2uiSurface from "./A2uiSurface";
import { statusSurface } from "./shared/statusSurface";
import { ModelPickerState } from "./ModelPickerHost";
import { parseScopedBotId } from "./botRowOrder";
import { errorText, Row, Sheet, SwitchRow } from "./SettingsRows";
import { memberTeam } from "./teamAccess";
import { UpdateHost } from "./UpdateHost";
import type { WidgetDraft, WidgetOptions, WidgetSave } from "./shared/homeWidgets";
import { editedWidgetOptions, iconLabel, type IconSelection } from "./shared/widgetIconPicker";
import { WidgetIconPicker } from "./WidgetIconPicker";
import {
  coastHills, notesNotice, refreshNotice, removalNotice, widgetCadences, widgetCapability, widgetIconCapability,
  widgetNameLimit, widgetOptions, widgetSample, widgetSettings, widgetSizes, widgetStyles,
} from "./shared/widgetPreview";
import "./WidgetPreview.css";

type Props = { chatId: string; cardId: string; widget: WidgetDraft };

function Sample({ widget, options }: { widget: WidgetDraft; options: WidgetOptions }) {
  const { palette, size, rows, list, join, updated, empty, bars, coast, art } = widgetSample(widget, options);
  const score = widget.kind === "score";
  const pad = art?.reserve;
  return (
    <div className="widget-sample" data-kind={widget.kind} data-size={size.value} data-art={art ? "true" : undefined} style={{ maxWidth: size.width, minHeight: size.height, color: palette.fg, background: palette.bg,
      ...(pad && { paddingLeft: `calc(16px + ${pad.left}px)`, paddingRight: `calc(16px + ${pad.right}px)`, paddingTop: `calc(16px + ${pad.top}px)`, paddingBottom: `calc(16px + ${pad.bottom}px)` }) }}>
      {/* An <img> never runs script, and the host already reduced the art to plain shapes. */}
      {art && <img className="widget-art" alt="" aria-hidden="true" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(art.svg)}`} />}
      {coast && (
        <svg className="widget-coast" viewBox="0 0 166 174" aria-hidden="true">
          {[39, 60, 83].map(r => <circle key={r} cx="114" cy="80" r={r} fill="none" stroke="#8facd9" opacity=".28" />)}
          <circle cx="114" cy="80" r="27" fill="#ffca73" />
          <path fill="#ee9965" d="M87 80a27 27 0 0 0 54 0Z" />
          {coastHills.map(([fill, d]) => <path key={fill} fill={fill} d={d} />)}
        </svg>
      )}
      <b style={{ color: palette.accent }}>{rows[0]?.when || options.title}</b>
      <div className={score ? "widget-scores" : "widget-items"}>
        {!rows.length && <strong>{empty}</strong>}
        {rows.map((item, i) => (
          <div key={i}>
            {!!i && item.when && <b style={{ color: palette.accent }}>{item.when}</b>}
            {list ? <span>{item.aisle && <b style={{ color: palette.accent }}>{item.aisle} </b>}{item.label}{item.value != null && ` × ${item.value}`}{item.detail && ` · ${item.detail}`}</span> : score || widget.kind === "metric" ? (
              <>{(score || item.label !== options.title) && <span>{item.label}</span>}<strong>{item.value ?? "Not available"}</strong></>
            ) : <strong>{item.label}</strong>}
            {score && <span className="widget-point" style={{ background: palette.fg, color: palette.bg }} aria-hidden="true"><Plus size={18} /></span>}
            {!list && !!item.detail && <small>{item.detail}</small>}
          </div>
        ))}
      </div>
      {!!bars.length && <div className="widget-bars" aria-hidden="true">{bars.map((v, i) => <span key={i} style={{ height: `${v * 100}%` }} />)}</div>}
      {!score && <div className="widget-foot">
        {join && <b style={{ background: palette.fg, color: palette.bg }}><Video size={16} aria-hidden="true" /> Join</b>}
        {updated && <small>{updated}</small>}
      </div>}
    </div>
  );
}

function Source({ widget, options }: { widget: WidgetDraft; options: WidgetOptions }) {
  const { cadence } = widgetSettings(widget, options);
  return (
    <div className="widget-source">
      {widget.source && <div>Source: <bdi>{widget.source}</bdi></div>}
      {widget.readTool && <div>Read tool: <bdi>{widget.readTool}</bdi></div>}
      {widget.refresh && <div>Refresh instructions: <bdi>{widget.refresh}</bdi></div>}
      {widget.source || widget.refresh ? <div>Scheduled refresh: {cadence}</div> : widget.kind === "score" && <div>Keep score on your phone.</div>}
      {!!options.everyMinutes && <div>{refreshNotice}</div>}
    </div>
  );
}

export function WidgetPreview(props: Props) {
  const state = useContext(ModelPickerState);
  const remote = state?.remote;
  const scoped = parseScopedBotId(props.chatId);
  const host = remote?.unified ? remote.unifiedHosts?.find(h => h.id === scoped?.hostId) : remote?.using;
  const hostId = scoped?.hostId ?? host?.id ?? "local";
  const key = JSON.stringify([hostId, remote?.selection, props.chatId, props.cardId, props.widget.revision, props.widget.source, props.widget.refresh]);
  const offline = !state || (!!scoped && !remote?.unified) || (hostId !== "local" && host?.state !== "online");
  const member = host?.member || (state && memberTeam(state));
  return <WidgetCard key={key} {...props} hostId={hostId} selection={remote?.selection} unified={!!remote?.unified}
    iconUpdate={host && hostId !== "local" && !host.capabilities?.includes(widgetIconCapability) ? host.name : undefined}
    problem={member ? "Only the computer's owner can save widgets." : offline ? "Reconnect to manage this widget." : ""}
    update={host && hostId !== "local" && !host.capabilities?.includes(widgetCapability) ? host.name : undefined} />;
}

const WidgetCard = memo(function WidgetCard({ chatId, cardId, widget, hostId, selection, unified, problem, update, iconUpdate }: Props & {
  hostId: string; selection?: number; unified: boolean; problem: string; update?: string; iconUpdate?: string;
}) {
  const [draft, edit] = useState<WidgetOptions>();
  const [choice, choose] = useState<IconSelection>();
  const [picking, pick] = useState(false);
  const preview = choice ? { ...widget, ...choice } : widget;
  const [approved, approve] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const saved = widget.revision > 0;
  const options = widgetOptions(widget);
  const { connected, notes, join, needsConsent, nameError } = widgetSettings(widget, draft ?? options);
  const blocked = busy || !!problem || !!update;
  const invalid = !!nameError || (needsConsent && !approved) || (!!choice && !!iconUpdate);
  function cancel() {
    if (busy) return;
    edit(undefined);
    choose(undefined);
    pick(false);
    approve(false);
    setError("");
  }
  async function save(change: WidgetSave) {
    if (blocked || (!("remove" in change) && invalid)) return;
    if ("remove" in change && !window.confirm(`Remove “${widget.title}”?\n\n${removalNotice}`)) return;
    setBusy(true);
    setError("");
    try {
      const live = await window.botkins.remoteHosts();
      const target = unified ? live.hosts.find(h => h.id === hostId && h.included !== false) : live.using;
      if (selection !== live.selection || unified !== !!live.unified || (target?.id ?? "local") !== hostId ||
          (target && (target.member || target.state !== "online" || !target.capabilities?.includes(widgetCapability) ||
            ("icon" in change && !target.capabilities.includes(widgetIconCapability))))) {
        throw new Error("The computer changed or disconnected. Reopen this thread and try again.");
      }
      await window.botkins["chat.saveWidget"](chatId, cardId, change);
      cancel();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }
  const status = problem || error ? <div className="widget-error" role="alert">{problem || error}</div> : update ? <UpdateHost name={update} hostId={hostId} what="do this from here" /> : null;
  return (
    <section className="chat-card widget-preview" data-card-capture="true" data-card-title={widget.title} aria-label={widget.title}>
      <div role="status"><A2uiSurface chatId={chatId} surface={statusSurface({ id: `widget-${cardId}`, title: widget.title,
        caption: widgetSizes.find(s => s.value === widget.size)?.label, badge: saved ? { label: "Saved", tone: "positive" } : { label: "Widget preview", tone: "neutral" } })} /></div>
      <Sample widget={widget} options={options} />
      <Source widget={widget} options={options} />
      {saved && <div>Open this thread on your paired phone to add the widget to your Home Screen.</div>}
      {!draft && status}
      {!problem && !update && <div className="widget-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { setError(""); edit(options); }}><SlidersHorizontal size={16} aria-hidden="true" /> Edit</button>
        {saved ? <button type="button" className="widget-remove" disabled={busy} onClick={() => void save({ remove: true, revision: widget.revision })}>Remove widget</button>
          : <button type="button" className="primary" disabled={busy || invalid} onClick={() => void save(options)}>{busy ? "Saving…" : "Save widget"}</button>}
      </div>}
      {draft && picking && <WidgetIconPicker widget={preview} options={draft} cancel={() => pick(false)}
        done={selection => { choose(selection); pick(false); }} sample={current => <Sample widget={current} options={draft} />} />}
      {draft && !picking && <Sheet title="Edit widget" close={cancel} submit={() => void save(editedWidgetOptions(draft, choice))} footer={<>
        <button type="button" className="set-button" onClick={cancel} disabled={busy}>Cancel</button>
        <button type="submit" className="set-button primary" disabled={blocked || invalid}>{busy ? "Saving…" : "Save"}</button>
      </>}>
        <div className="widget-editor">
          <Sample widget={preview} options={draft} />
          <div className="widget-sizes" role="group" aria-label="Widget size">
            {widgetSizes.map(({ value, label }) => <button type="button" key={value} disabled={busy} aria-pressed={draft.size === value} onClick={() => edit({ ...draft, size: value })}>{label}</button>)}
          </div>
          <Row label="Name" help={nameError}>{(id, help) => <input id={id} aria-describedby={help} aria-invalid={!!nameError} required maxLength={widgetNameLimit} disabled={busy} value={draft.title} onChange={e => edit({ ...draft, title: e.target.value })} />}</Row>
          <Row label="Style">{id => <select id={id} disabled={busy} value={draft.style} onChange={e => edit({ ...draft, style: e.target.value as WidgetOptions["style"] })}>
            {Object.entries(widgetStyles).map(([style, palette]) => <option key={style} value={style}>{palette.label}</option>)}
          </select>}</Row>
          {iconUpdate ? <UpdateHost name={iconUpdate} hostId={hostId} what="edit widget icons" /> :
            <Row label="Icon">{id => <button id={id} type="button" className="set-button" disabled={busy} onClick={() => pick(true)}>{iconLabel(preview.icon?.name ?? "")}</button>}</Row>}
          {notes && <SwitchRow label="Show notes" help={notesNotice} checked={draft.showNotes} disabled={busy} onChange={showNotes => edit({ ...draft, showNotes })} />}
          {join && <SwitchRow label="Show Join button" checked={draft.showJoin} disabled={busy} onChange={showJoin => edit({ ...draft, showJoin })} />}
          <Source widget={widget} options={draft} />
          {connected && <Row label="Refresh">{id => <select id={id} disabled={busy} value={draft.everyMinutes} onChange={e => {
            approve(false);
            edit({ ...draft, everyMinutes: Number(e.target.value) as WidgetOptions["everyMinutes"] });
          }}>
            {widgetCadences.map(([minutes, label]) => <option key={minutes} value={minutes}>{label}</option>)}
          </select>}</Row>}
          {needsConsent && <SwitchRow label="Allow scheduled bot runs" checked={approved} disabled={busy} onChange={approve} />}
          {status}
        </div>
      </Sheet>}
    </section>
  );
});
