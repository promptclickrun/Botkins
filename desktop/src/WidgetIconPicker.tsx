import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Ban, Check, Search } from "lucide-react";
import { luminance } from "./marketColors";
import { Sheet } from "./SettingsRows";
import type { WidgetDraft } from "./shared/homeWidgets";
import {
  clearIconNotice, iconLabel, iconPlacements, iconSizes, iconSwatches, initialIcon, loadIconCatalog,
  placements, selectIcon, weights, type IconCatalog, type IconPickerProps,
} from "./shared/widgetIconPicker";

const batch = 48;

export function WidgetIconPicker({ widget, options, sample, cancel, done }: IconPickerProps & { sample: (w: WidgetDraft) => ReactNode }) {
  const [catalog, setCatalog] = useState<IconCatalog>();
  const [error, setError] = useState("");
  const [icon, setIcon] = useState(() => initialIcon(widget));
  const [query, search] = useState("");
  const [limit, show] = useState(batch);
  useEffect(() => loadIconCatalog(setCatalog, setError), []);
  const matches = useMemo(() => catalog?.searchIcons(query, widget.icon?.name) ?? [], [catalog, query, widget.icon]);
  const selection = useMemo(() => catalog && selectIcon(catalog, icon), [catalog, icon]);
  const preview = useMemo(() => sample({ ...widget, ...selection }), [widget, sample, selection]);
  const positions = iconPlacements(widget);
  function finish() {
    if (!selection) return;
    if (widget.icon && !selection.icon && !window.confirm(clearIconNotice)) return;
    done(selection);
  }
  return <Sheet title="Icon" close={cancel} submit={finish} footer={<>
    <button type="button" className="set-button" onClick={cancel}>Cancel</button>
    <button type="submit" className="set-button primary" disabled={!selection}>Done</button>
  </>}>
    <div className="widget-editor widget-icon-picker">
      <div className="widget-icon-preview" data-large={options.size === "large"}>{preview}</div>
      <div className="widget-icon-search">
        <Search size={17} aria-hidden="true" />
        <input type="search" placeholder="Search Phosphor icons" aria-label="Search Phosphor icons" value={query}
          onChange={e => { search(e.target.value); show(batch); }} onKeyDown={e => { if (e.key === "Enter") e.preventDefault(); }} />
      </div>
      {error ? <div className="widget-error" role="alert">{error}</div> : !catalog ? <div role="status">Loading icons…</div> :
        <div className="widget-icon-grid" role="group" aria-label="Phosphor icons" key={query}>
          {!matches.length && <span role="status">No matching icons</span>}
          {matches.slice(0, limit).map(name => <button type="button" key={name} title={iconLabel(name)} aria-label={iconLabel(name)}
            aria-pressed={icon.name === name} onClick={() => setIcon({ ...icon, name })}>
            <svg viewBox="0 0 256 256" width="28" height="28" aria-hidden="true" fill="currentColor">
              {catalog.iconPaths(name, icon.weight).map(({ d, opacity }, i) => <path key={i} d={d} opacity={opacity} />)}
            </svg>
          </button>)}
          {matches.length > limit && <button className="set-button" type="button" onClick={() => show(limit + batch)}>Show more icons</button>}
        </div>}
      <div className="widget-icon-controls">
        <strong aria-live="polite">{iconLabel(icon.name)}</strong>
        <select aria-label="Icon weight" value={icon.weight} onChange={e => {
          const weight = weights.find(value => value === e.target.value);
          if (weight) setIcon({ ...icon, weight });
        }}>{weights.map(value => <option key={value} value={value}>{iconLabel(value)}</option>)}</select>
      </div>
      <div className="widget-icon-colors" role="group" aria-label="Icon color">
        {iconSwatches(widget, options, luminance).map(({ label, fill, color }) => <button key={label} type="button" title={label}
          aria-label={label} aria-pressed={icon.color === color} onClick={() => setIcon({ ...icon, color })}>
          <span style={{ background: fill, color: luminance(fill) > 0.18 ? "#000" : "#fff" }}>{icon.color === color && <Check size={17} aria-hidden="true" />}</span>
        </button>)}
      </div>
      <div className="widget-icon-controls">
        <button type="button" className="set-button" onClick={() => setIcon({ ...icon, name: "" })} disabled={!icon.name}><Ban size={16} aria-hidden="true" /> No icon</button>
        <label>Size<select aria-label="Icon size" value={icon.size ?? "Auto"} onChange={e => setIcon({ ...icon, size: e.target.value === "Auto" ? undefined : Number(e.target.value) })}>
          {iconSizes(icon.size).map(size => <option key={size}>{size}</option>)}
        </select></label>
        <select aria-label="Icon placement" value={icon.position} onChange={e => {
          const position = positions.find(value => value === e.target.value);
          if (position) setIcon({ ...icon, position });
        }}>{positions.map(position => <option key={position} value={position}>{placements[position]}</option>)}</select>
      </div>
      {catalog && <details className="widget-icon-license"><summary>Phosphor Icons license</summary>{catalog.license}</details>}
    </div>
  </Sheet>;
}
