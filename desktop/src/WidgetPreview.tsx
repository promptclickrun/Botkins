import { memo, useContext, useId, useState, useSyncExternalStore } from "react";
import { SlidersHorizontal } from "lucide-react";
import { APPEARANCE_EVENT } from "./appearance";
import { widgetFace } from "./shared/widgetFace";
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
  notesNotice, refreshNotice, removalNotice, widgetCadences, widgetCapability, widgetIconCapability,
  phoneSizes, tabletSizes, widgetLayoutCapability, widgetNameLimit, widgetOptions, widgetSettings, widgetSizes, widgetStyles,
} from "./shared/widgetPreview";
import "./WidgetPreview.css";

type Props = { chatId: string; cardId: string; widget: WidgetDraft };

function subscribeAppearance(changed: () => void) {
  window.addEventListener(APPEARANCE_EVENT, changed);
  return () => window.removeEventListener(APPEARANCE_EVENT, changed);
}

function Sample({ widget, options }: { widget: WidgetDraft; options: WidgetOptions }) {
  const dark = useSyncExternalStore(subscribeAppearance, () => document.documentElement.dataset.mode === "dark");
  const id = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const { size, bg, description, svg, drawn } = widgetFace(widget, options, dark, Date.now(), { idPrefix: `w${id}`, platform: "web", fluid: true });
  // A drawn layout is inline so its text uses the app's Open Sans and Lora, the faces the host
  // measured. Every value in it was re-checked by drawingSvg, and text is character data only.
  if (drawn) return <div className="widget-sample widget-art widget-drawn" data-size={size.value} role="img" aria-label={description}
    style={{ background: bg, width: size.width, aspectRatio: `${size.width} / ${size.height}`, overflow: "hidden" }} dangerouslySetInnerHTML={{ __html: svg }} />;
  return <img className="widget-sample widget-art" data-size={size.value} alt={description} style={{ background: bg }}
    width={size.width} height={size.height} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} />;
}

const Comparison = memo(function Comparison({ widget }: Pick<Props, "widget">) {
  const options = widgetOptions(widget);
  const [tablet, setTablet] = useState(!!widget.tabletSize);
  return <>
    <div className="widget-sizes widget-devices" role="group" aria-label="Preview device">
      <button type="button" aria-pressed={!tablet} onClick={() => setTablet(false)}>Phone</button>
      <button type="button" aria-pressed={tablet} onClick={() => setTablet(true)}>iPad</button>
    </div>
    <div className="widget-comparison" data-tablet={tablet} role="group" aria-label="Compare widget sizes" tabIndex={0}>
      {(tablet ? tabletSizes : phoneSizes).map(({ value, label }) => <figure key={value}>
        <figcaption>{label}</figcaption>
        <Sample widget={widget} options={{ ...options, size: value }} />
      </figure>)}
    </div>
  </>;
});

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
    tabletSizesAvailable={hostId === "local" || !!host?.capabilities?.includes(widgetLayoutCapability)}
    iconUpdate={host && hostId !== "local" && !host.capabilities?.includes(widgetIconCapability) ? host.name : undefined}
    problem={member ? "Only the computer's owner can save widgets." : offline ? "Reconnect to manage this widget." : ""}
    update={host && hostId !== "local" && !host.capabilities?.includes(widgetCapability) ? host.name : undefined} />;
}

const WidgetCard = memo(function WidgetCard({ chatId, cardId, widget, hostId, selection, unified, problem, update, iconUpdate, tabletSizesAvailable }: Props & {
  tabletSizesAvailable: boolean;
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
  const { connected, notes, join, needsConsent, nameError, drawn } = widgetSettings(widget, draft ?? options);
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
            ("icon" in change && !target.capabilities.includes(widgetIconCapability)) ||
            ("size" in change && tabletSizes.some(s => s.value === change.size) && !target.capabilities.includes(widgetLayoutCapability))))) {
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
        caption: "Home Screen sizes", badge: saved ? { label: "Saved", tone: "positive" } : { label: "Widget preview", tone: "neutral" } })} /></div>
      <Comparison widget={widget} />
      <Source widget={widget} options={options} />
      {saved && <div>Open this thread on your paired phone or iPad to add the widget to your Home Screen.</div>}
      {!draft && status}
      {!problem && !update && <div className="widget-actions">
        <button type="button" className="secondary" disabled={busy} onClick={() => { setError(""); edit(options); }}><SlidersHorizontal size={16} aria-hidden="true" /> Edit</button>
        {saved ? <button type="button" className="widget-remove" disabled={busy} onClick={() => void save({ remove: true, revision: widget.revision })}>Remove widget</button>
          : <button type="button" className="primary" disabled={busy || invalid} onClick={() => void save(options)}>{busy ? "Saving…" : "Save widget"}</button>}
      </div>}
      {draft && picking && !drawn && <WidgetIconPicker widget={preview} options={draft} cancel={() => pick(false)}
        done={selection => { choose(selection); pick(false); }} sample={current => <Sample widget={current} options={draft} />} />}
      {draft && !picking && <Sheet title="Edit widget" close={cancel} submit={() => void save(editedWidgetOptions(draft, choice))} footer={<>
        <button type="button" className="set-button" onClick={cancel} disabled={busy}>Cancel</button>
        <button type="submit" className="set-button primary" disabled={blocked || invalid}>{busy ? "Saving…" : "Save"}</button>
      </>}>
        <div className="widget-editor">
          <Sample widget={preview} options={draft} />
          <div className="widget-sizes" role="group" aria-label="Widget size">
            {(tabletSizesAvailable ? widgetSizes : phoneSizes).map(({ value, label }) => <button type="button" key={value} disabled={busy} aria-pressed={draft.size === value} onClick={() => edit({ ...draft, size: value })}>{label}</button>)}
          </div>
          <Row label="Name" help={nameError}>{(id, help) => <input id={id} aria-describedby={help} aria-invalid={!!nameError} required maxLength={widgetNameLimit} disabled={busy} value={draft.title} onChange={e => edit({ ...draft, title: e.target.value })} />}</Row>
          {!drawn && <Row label="Style">{id => <select id={id} disabled={busy} value={draft.style} onChange={e => edit({ ...draft, style: e.target.value as WidgetOptions["style"] })}>
            {Object.entries(widgetStyles).map(([style, palette]) => <option key={style} value={style}>{palette.label}</option>)}
          </select>}</Row>}
          {drawn ? null : iconUpdate ? <UpdateHost name={iconUpdate} hostId={hostId} what="edit widget icons" /> :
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
