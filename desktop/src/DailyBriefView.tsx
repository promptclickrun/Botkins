import { useEffect, useMemo, useState, type CSSProperties } from "react";
import { Check, ChevronDown, ChevronUp, ExternalLink, MapPin, Phone, StickyNote } from "lucide-react";
import {
  resolveActionConfirmConfig,
  resolveDailyBrief,
  type A2uiDailyBriefAction,
  type A2uiDailyBriefEvent,
  type A2uiDailyBriefGroup,
} from "../desktop/link/a2ui.mjs";
import "./a2uiDailyBrief.css";

export interface DailyBriefViewProps {
  comp: Record<string, any>;
  dataModel: Record<string, unknown>;
  ctx: Record<string, any>;
  weightStyle?: CSSProperties;
  a11yLabel?: string;
  readOnly?: boolean;
  busyId: string | null;
  onPatchPointer: (pointer: string, value: unknown) => Promise<boolean> | void;
  onTriggerAction: (comp: Record<string, any>, action: any, ctx: Record<string, any>) => Promise<boolean> | void;
  onOpenLink: (url: string) => void;
}

function escapePointerSegment(seg: string): string {
  return String(seg).replace(/~/g, "~0").replace(/\//g, "~1");
}

export function DailyBriefView({
  comp,
  dataModel,
  ctx,
  weightStyle,
  a11yLabel,
  readOnly,
  busyId,
  onPatchPointer,
  onTriggerAction,
  onOpenLink,
}: DailyBriefViewProps) {
  const [nowTick, setNowTick] = useState<number>(() => Date.now());
  const [showQuiet, setShowQuiet] = useState<boolean>(false);
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [localConflicts, setLocalConflicts] = useState<Record<string, string | null>>({});
  const [localNotes, setLocalNotes] = useState<Record<string, boolean>>({});
  const [armedActionId, setArmedActionId] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const timer = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);

  const brief = useMemo(() => {
    const base = resolveDailyBrief(comp, dataModel, ctx, { now: new Date(nowTick) });
    const hasLocalConflicts = !base.selectedConflictsPath && Object.keys(localConflicts).length > 0;
    const hasLocalNotes = !base.notesStatePath && Object.keys(localNotes).length > 0;
    if (!hasLocalConflicts && !hasLocalNotes) return base;

    const mergedModel = structuredClone(dataModel || {}) as Record<string, any>;
    const tempComp = { ...comp };
    if (hasLocalConflicts) {
      mergedModel.__dailyBriefLocalConflicts = localConflicts;
      tempComp.selectedConflictsPath = "/__dailyBriefLocalConflicts";
    }
    if (hasLocalNotes) {
      mergedModel.__dailyBriefLocalNotes = localNotes;
      tempComp.notesStatePath = "/__dailyBriefLocalNotes";
    }
    return resolveDailyBrief(tempComp, mergedModel, ctx, { now: new Date(nowTick) });
  }, [comp, dataModel, ctx, nowTick, localConflicts, localNotes]);

  const quietFolded = brief.hideQuietByDefault && brief.quietCount > 0 && !showQuiet;
  const visibleGroups = useMemo(
    () => (quietFolded ? brief.groups.filter((g) => !g.isQuietOnly) : brief.groups),
    [brief.groups, quietFolded],
  );

  const nowBeforeIndex = useMemo(() => {
    if (brief.nowMinutes === null || visibleGroups.length === 0) return -1;
    const firstFuture = visibleGroups.findIndex(
      (g) => g.startMin !== null && g.startMin > (brief.nowMinutes as number),
    );
    if (firstFuture <= 0) return -1;
    return firstFuture;
  }, [brief.nowMinutes, visibleGroups]);

  const toggleExpand = (evId: string) => {
    setExpandedIds((prev) => ({ ...prev, [evId]: !prev[evId] }));
  };

  const handleSelectConflict = (group: A2uiDailyBriefGroup, ev: A2uiDailyBriefEvent) => {
    if (readOnly || !group.conflictGroup) return;
    const nextValue = group.selectedEventId === ev.id ? null : ev.id;
    if (brief.selectedConflictsPath) {
      const base = brief.selectedConflictsPath.replace(/\/$/, "");
      void onPatchPointer(`${base}/${escapePointerSegment(group.conflictGroup)}`, nextValue);
    } else {
      setLocalConflicts((prev) => ({ ...prev, [group.conflictGroup!]: nextValue }));
    }
  };

  const handleToggleNote = (noteId: string, currentDone: boolean) => {
    if (readOnly) return;
    const next = !currentDone;
    if (brief.notesStatePath) {
      const base = brief.notesStatePath.replace(/\/$/, "");
      void onPatchPointer(`${base}/${escapePointerSegment(noteId)}`, next);
    } else {
      setLocalNotes((prev) => ({ ...prev, [noteId]: next }));
    }
  };

  const handleActionClick = (act: A2uiDailyBriefAction) => {
    if (readOnly || busyId !== null) return;
    const confirmCfg = resolveActionConfirmConfig(
      {
        action: act.action,
        label: act.label,
        title: brief.title || act.label,
        id: `${comp.id}:${act.id}`,
        confirm: act.confirm,
      },
      dataModel,
      ctx,
    );
    if (confirmCfg && armedActionId !== act.id) {
      setArmedActionId(act.id);
      return;
    }
    setArmedActionId(null);
    void onTriggerAction({ ...comp, id: `${comp.id}:${act.id}` }, act.action, ctx);
  };

  const armedAction = armedActionId ? brief.actions.find((a) => a.id === armedActionId) || null : null;
  const armedConfirmCfg = armedAction
    ? resolveActionConfirmConfig(
        {
          action: armedAction.action,
          label: armedAction.label,
          title: brief.title || armedAction.label,
          id: `${comp.id}:${armedAction.id}`,
          confirm: armedAction.confirm,
        },
        dataModel,
        ctx,
      )
    : null;

  const renderEventDetails = (ev: A2uiDailyBriefEvent) => (
    <div className="a2ui-db-details" role="region" aria-label={`Details for ${ev.title}`}>
      {ev.location && (
        <div className="a2ui-db-detail-row">
          <MapPin size={13} aria-hidden="true" />
          <span>{ev.location}</span>
        </div>
      )}
      {ev.phone && (
        <div className="a2ui-db-detail-row">
          <Phone size={13} aria-hidden="true" />
          <a href={`tel:${ev.phone.replace(/[^\d+]/g, "")}`} className="a2ui-db-detail-link">
            {ev.phone}
          </a>
        </div>
      )}
      {ev.safeUrl && (
        <div className="a2ui-db-detail-row">
          <ExternalLink size={13} aria-hidden="true" />
          <button
            type="button"
            className="a2ui-db-detail-link-btn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenLink(ev.safeUrl);
            }}
          >
            {ev.safeUrl.replace(/^https?:\/\//i, "").replace(/\/$/, "")}
          </button>
        </div>
      )}
      {ev.notes && (
        <div className="a2ui-db-detail-row is-notes">
          <StickyNote size={13} aria-hidden="true" />
          <span>{ev.notes}</span>
        </div>
      )}
    </div>
  );

  return (
    <article
      className="a2ui-daily-brief"
      style={weightStyle}
      aria-label={a11yLabel || brief.title || brief.eyebrow}
    >
      <header className="a2ui-db-top">
        <span className="a2ui-db-eyebrow">{brief.eyebrow}</span>
        {brief.locationWeather && <span className="a2ui-db-loc">{brief.locationWeather}</span>}
      </header>

      <div className="a2ui-db-heading">
        {brief.title && <h2 className="a2ui-db-title">{brief.title}</h2>}
        {brief.lead && <p className="a2ui-db-lead">{brief.lead}</p>}
      </div>

      {brief.horizon && (
        <section
          className={`a2ui-db-horizon tone-${brief.horizon.tone}`}
          aria-label="Day horizon"
        >
          <div className="a2ui-db-horizon-row">
            {brief.weather ? (
              <div className="a2ui-db-weather">
                {brief.weather.temp && <strong className="a2ui-db-temp">{brief.weather.temp}</strong>}
                <div className="a2ui-db-weather-copy">
                  <span className="a2ui-db-cond">
                    {[brief.weather.condition, brief.weather.detail].filter(Boolean).join(" · ")}
                  </span>
                </div>
              </div>
            ) : (
              <div className="a2ui-db-weather">
                <span className="a2ui-db-cond">Day overview</span>
              </div>
            )}

            {brief.stats.length > 0 && (
              <div className="a2ui-db-stats" aria-live="polite">
                {brief.stats.map((st, idx) => (
                  <div key={`${st.label}-${idx}`} className={`a2ui-db-stat tone-${st.tone}`}>
                    <strong className="a2ui-db-stat-val">{st.value}</strong>
                    <span className="a2ui-db-stat-lbl">{st.label}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {brief.horizon.showBar && (
            <div className="a2ui-db-bar-wrap" aria-hidden="true">
              <div className="a2ui-db-bar-track">
                {brief.horizon.segments.map((seg) => (
                  <span
                    key={seg.id}
                    className={`a2ui-db-bar-seg kind-${seg.kind}`}
                    title={seg.title}
                    style={{ left: `${seg.leftPct}%`, width: `${seg.widthPct}%` }}
                  />
                ))}
                {brief.horizon.nowPct !== null && (
                  <span
                    className="a2ui-db-bar-now"
                    style={{ left: `${brief.horizon.nowPct}%` }}
                  />
                )}
              </div>
              <div className="a2ui-db-bar-ticks">
                {brief.horizon.ticks.map((tick, ti) => (
                  <span key={`${tick.minutes}-${ti}`} className="a2ui-db-bar-tick">
                    {tick.label}
                  </span>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {brief.allDay.length > 0 && (
        <div className="a2ui-db-allday" aria-label="All-day items">
          <span className="a2ui-db-allday-lbl">All day</span>
          <div className="a2ui-db-allday-pills">
            {brief.allDay.map((item) => (
              <span key={item.id} className={`a2ui-db-allday-pill tone-${item.tone}`}>
                {item.title}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="a2ui-db-timeline" role="list" aria-label="Schedule timeline">
        {visibleGroups.map((group, gIdx) => {
          const showNowRule = nowBeforeIndex === gIdx;
          if (group.isClash) {
            return (
              <div key={group.key} className="a2ui-db-timeline-slot" role="listitem">
                {showNowRule && (
                  <div className="a2ui-db-now-rule" aria-label={`Current time ${brief.nowLabel}`}>
                    <span className="a2ui-db-now-time">{brief.nowLabel}</span>
                    <span className="a2ui-db-now-line" aria-hidden="true" />
                  </div>
                )}
                <div className={`a2ui-db-row is-clash${group.settled ? " is-settled" : ""}`}>
                  <div className="a2ui-db-time-col">
                    <span className="a2ui-db-time">{group.anchorTime}</span>
                  </div>
                  <div className="a2ui-db-clash-body">
                    <div className={`a2ui-db-clash-caption${group.settled ? " is-settled" : ""}`}>
                      {group.clashCaption}
                    </div>
                    <div className="a2ui-db-clash-list">
                      {group.events.map((ev) => {
                        const expanded = Boolean(expandedIds[ev.id]);
                        return (
                          <div
                            key={ev.id}
                            className={`a2ui-db-clash-item${ev.isSelected ? " is-selected" : ""}${ev.isSkipped ? " is-skipped" : ""}${ev.isPast ? " is-past" : ""}`}
                          >
                            <div className="a2ui-db-clash-item-main">
                              {ev.hasDetails ? (
                                <button
                                  type="button"
                                  className="a2ui-db-event-trigger"
                                  aria-expanded={expanded}
                                  onClick={() => toggleExpand(ev.id)}
                                >
                                  <span className="a2ui-db-ev-title-line">
                                    <span className="a2ui-db-ev-title">{ev.title}</span>
                                    {ev.displayDuration && (
                                      <span className="a2ui-db-ev-inline-dur">{ev.displayDuration}</span>
                                    )}
                                  </span>
                                  {(ev.meta || ev.calendar) && (
                                    <span className="a2ui-db-ev-meta">
                                      {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                                    </span>
                                  )}
                                </button>
                              ) : (
                                <div className="a2ui-db-event-static">
                                  <span className="a2ui-db-ev-title-line">
                                    <span className="a2ui-db-ev-title">{ev.title}</span>
                                    {ev.displayDuration && (
                                      <span className="a2ui-db-ev-inline-dur">{ev.displayDuration}</span>
                                    )}
                                  </span>
                                  {(ev.meta || ev.calendar) && (
                                    <span className="a2ui-db-ev-meta">
                                      {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                                    </span>
                                  )}
                                </div>
                              )}
                              <button
                                type="button"
                                className={`a2ui-db-attend-pill${ev.isSelected ? " is-attending" : ""}`}
                                aria-pressed={ev.isSelected}
                                disabled={readOnly}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleSelectConflict(group, ev);
                                }}
                              >
                                {ev.isSelected && <Check size={11} aria-hidden="true" />}
                                <span>{ev.isSelected ? "Attending" : "Attend"}</span>
                              </button>
                            </div>
                            {ev.hasDetails && expanded && renderEventDetails(ev)}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>
            );
          }

          const ev = group.events[0];
          if (!ev) return null;
          const expanded = Boolean(expandedIds[ev.id]);

          return (
            <div key={group.key} className="a2ui-db-timeline-slot" role="listitem">
              {showNowRule && (
                <div className="a2ui-db-now-rule" aria-label={`Current time ${brief.nowLabel}`}>
                  <span className="a2ui-db-now-time">{brief.nowLabel}</span>
                  <span className="a2ui-db-now-line" aria-hidden="true" />
                </div>
              )}
              <div
                className={`a2ui-db-row kind-${ev.kind}${ev.isQuiet ? " is-quiet" : ""}${ev.isPast ? " is-past" : ""}${ev.isCurrent ? " is-current" : ""}`}
              >
                <div className="a2ui-db-time-col">
                  <span className="a2ui-db-time">{group.anchorTime}</span>
                  {group.anchorDuration && <span className="a2ui-db-dur">{group.anchorDuration}</span>}
                </div>
                <div className="a2ui-db-body-col">
                  {ev.hasDetails ? (
                    <button
                      type="button"
                      className="a2ui-db-event-trigger"
                      aria-expanded={expanded}
                      onClick={() => toggleExpand(ev.id)}
                    >
                      <span className="a2ui-db-ev-title-row">
                        <span className="a2ui-db-ev-title">{ev.title}</span>
                        <span className="a2ui-db-ev-chevron" aria-hidden="true">
                          {expanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                        </span>
                      </span>
                      {(ev.meta || ev.calendar) && (
                        <span className="a2ui-db-ev-meta">
                          {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </button>
                  ) : (
                    <div className="a2ui-db-event-static">
                      <span className="a2ui-db-ev-title">{ev.title}</span>
                      {(ev.meta || ev.calendar) && (
                        <span className="a2ui-db-ev-meta">
                          {[ev.meta, ev.calendar].filter(Boolean).join(" · ")}
                        </span>
                      )}
                    </div>
                  )}
                  {ev.hasDetails && expanded && renderEventDetails(ev)}
                </div>
              </div>
            </div>
          );
        })}

        {brief.hideQuietByDefault && brief.quietCount > 0 && (
          <button
            type="button"
            className="a2ui-db-quiet-toggle"
            aria-expanded={showQuiet}
            onClick={() => setShowQuiet((prev) => !prev)}
          >
            {showQuiet
              ? `Hide ${brief.quietCount} focus, study & break ${brief.quietCount === 1 ? "block" : "blocks"}`
              : brief.quietToggleLabel}
          </button>
        )}
      </div>

      {brief.notes.length > 0 && (
        <section className="a2ui-db-notes" aria-label="Notes">
          {brief.notes.map((note) => (
            <button
              key={note.id}
              type="button"
              role="checkbox"
              aria-checked={note.done}
              disabled={readOnly}
              className={`a2ui-db-note-row${note.done ? " is-done" : ""}`}
              onClick={() => handleToggleNote(note.id, note.done)}
            >
              <span className="a2ui-db-note-circle" aria-hidden="true">
                {note.done && <Check size={10} />}
              </span>
              <span className="a2ui-db-note-label">{note.label}</span>
              {note.meta && <span className="a2ui-db-note-meta">{note.meta}</span>}
            </button>
          ))}
        </section>
      )}

      {brief.actions.length > 0 && (
        <footer className="a2ui-db-actions">
          {armedAction && armedConfirmCfg ? (
            <div
              className={`a2ui-confirm-inline tone-${armedConfirmCfg.tone}`}
              role="alertdialog"
              aria-label={armedConfirmCfg.prompt}
            >
              <span className="a2ui-confirm-prompt">{armedConfirmCfg.prompt}</span>
              <button
                type="button"
                className="a2ui-btn default a2ui-btn-sm"
                onClick={() => setArmedActionId(null)}
              >
                {armedConfirmCfg.cancelLabel}
              </button>
              <button
                type="button"
                className={`a2ui-btn primary a2ui-btn-sm tone-${armedConfirmCfg.tone}`}
                disabled={readOnly || busyId !== null}
                onClick={() => handleActionClick(armedAction)}
              >
                {armedConfirmCfg.confirmLabel}
              </button>
            </div>
          ) : (
            brief.actions.map((act) => (
              <button
                key={act.id}
                type="button"
                className={`a2ui-db-action-pill variant-${act.variant}`}
                disabled={readOnly || busyId !== null}
                onClick={() => handleActionClick(act)}
              >
                {act.label}
              </button>
            ))
          )}
        </footer>
      )}
    </article>
  );
}
