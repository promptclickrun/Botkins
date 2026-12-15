import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { CloudRain, CloudSnow, CloudLightning, Cloud, CloudSun, CloudFog, Moon, Sun, MapPin, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { memberTeam } from './teamAccess';
import type { State } from './types';
import { observeVisibleAnimation } from './visibleAnimation';
import { inboxClock, inboxHeader } from './shared/inboxSky';
import { weatherCredit } from './shared/inboxWeather';
import { weekView } from './shared/inboxWeek';
import { InboxCoast } from './InboxCoast';
import { useInboxWeather } from './useInboxWeather';
import './inboxDaybreak.css';

const icons = { sun: Sun, partly: CloudSun, cloud: Cloud, fog: CloudFog, rain: CloudRain, snow: CloudSnow, storm: CloudLightning };

function ForecastDays({ days }: Pick<NonNullable<ReturnType<typeof weekView>>, 'days'>) {
  return <ol className="weather-week" aria-label="Daily temperatures">
    {days.map(day => {
      const Glyph = day.icon && icons[day.icon];
      return <li key={day.key} aria-label={day.description} title={day.description}>
        <span className="weather-day">{day.label}</span>
        {!day.available ? <span className="weather-missing">Not available</span> : <>
          <span className="weather-symbol" data-icon={day.icon} aria-hidden="true">
            {Glyph && <Glyph size={21} strokeWidth={2.1} />}{day.chance && <small>{day.chance}</small>}
          </span>
          <span className="weather-low">{day.low}</span>
          <span className="weather-track" aria-hidden="true">
            <span style={{ left: `${day.start * 100}%`, right: `${(1 - day.end) * 100}%` }} />
            {day.current !== null && <i style={{ left: `${day.current * 100}%` }} />}
          </span>
          <span className="weather-high">{day.high}</span>
        </>}
      </li>;
    })}
  </ol>;
}

export function InboxDaybreak({ state, children, navigation, summary, composer }: {
  state: State; children?: ReactNode; navigation?: ReactNode; summary?: string; composer?: ReactNode;
}) {
  const el = useRef<HTMLElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState<'forecast' | 'alerts' | null>(null);
  const title = open === 'alerts' ? 'Weather alerts' : '7-day forecast';
  function show(page: 'forecast' | 'alerts') {
    setOpen(page);
    sheet.current?.showModal();
    sheet.current?.scrollTo(0, 0);
  }
  const [showing, setShowing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [now, setNow] = useState(inboxClock);
  useEffect(() => observeVisibleAnimation(el.current, (play, visible) => {
    setMoving(play === 'running');
    setShowing(visible);
  }), []);
  useEffect(() => {
    if (!showing) return;
    const tick = () => setNow(inboxClock());
    tick();
    const id = window.setInterval(tick, 30000);
    return () => window.clearInterval(id);
  }, [showing]);
  const { status, weather, alerts, enable, disable, refresh, refreshing = false, refreshLimited = false } = useInboxWeather();
  const week = useMemo(() => open === 'forecast' ? weekView(weather, now) : null, [open, now, weather]);
  const credit = weatherCredit(weather);
  const name = memberTeam(state)?.me.name || state.profile?.profile?.name;
  const zone = state.settings?.timezones?.home;
  const view = useMemo(() => inboxHeader(now, zone, name, weather, status, alerts), [now, zone, name, weather, status, alerts]);
  const { frame } = view;
  const Icon = !weather ? MapPin : frame.storm ? CloudLightning : frame.snow ? CloudSnow : frame.rain ? CloudRain :
    frame.cloud > 0.5 || frame.fog ? Cloud : frame.daylight < 0.5 ? Moon : Sun;
  return <section className="daybreak" ref={el} aria-label="Today" data-briefing={!!navigation}
    data-night={frame.daylight < 0.33} data-cloudy={frame.cloud > 0.5 || frame.fog > 0}>
    <div className="daybreak-art" aria-hidden="true">
      <InboxCoast frame={frame} active={!open && moving && state.settings?.appearance?.avatarAnimations !== false} />
    </div>
    {navigation}
    <div className="daybreak-actions">{children}</div>
    <div className="brief-greeting">
      <div className="daybreak-date">{view.date}</div>
      <h1>{view.title}</h1>
      {summary && <p>{summary}</p>}
    </div>
    <div className="daybreak-conditions">
      <button type="button" className="daybreak-weather" aria-haspopup="dialog" onClick={() => show('forecast')} aria-label={view.description} title={view.description}>
        <Icon size={18} aria-hidden="true" />{navigation && weather && status === 'ready' ? view.description.split('  ·  ')[0] : view.description}
      </button>
      {weather && <button type="button" className="daybreak-refresh" disabled={refreshing || refreshLimited} aria-busy={refreshing}
        onClick={refresh} aria-label="Refresh weather" title={refreshLimited ? 'Weather service busy. Try again later.' : refreshing ? 'Refreshing weather…' : 'Refresh weather'}>
        <RefreshCw size={16} aria-hidden="true" />
      </button>}
    </div>
    {view.warning && <button type="button" className="daybreak-weather daybreak-warning" aria-haspopup="dialog" onClick={() => show('alerts')}>
      <TriangleAlert size={18} aria-hidden="true" />{view.warning}
    </button>}
    {composer && <div className="brief-composer">{composer}</div>}
    <dialog ref={sheet} className="daybreak-sheet" aria-label={title} onClose={() => setOpen(null)}>
      <div className="weather-heading">
        <h2>{title}</h2>
        <button type="button" aria-label="Close" className="daybreak-close" onClick={() => sheet.current?.close()}><X size={18} /></button>
      </div>
      {open === 'alerts' && <>
        {!view.warnings.length && <p>Alerts are no longer available. Check the National Weather Service for updates.</p>}
        {view.warnings.map(alert => <article key={alert.id} className="weather-warning">
          <h3>{alert.event}</h3>
          <strong>Until {alert.until}</strong>
          <p>{alert.area}</p>
          {alert.instruction && <strong>{alert.instruction}</strong>}
          <p>{alert.description}</p>
        </article>)}
        <a className="daybreak-credit" href="https://www.weather.gov/" onClick={event => {
          event.preventDefault(); void window.botkins.openLink('https://www.weather.gov/');
        }}>National Weather Service</a>
      </>}
      {open === 'forecast' && <>
        <div className="weather-current">
          <div className="weather-scenery" aria-hidden="true"><InboxCoast frame={frame} active={false} /></div>
          {week ? <>
            <small>{status === 'stale' ? 'Last known' : 'As of'} {week.updated}</small>
            <span className="weather-temperature">{week.temperature}</span>
            <strong>{week.condition}</strong>
            <span>{week.range}</span>
          </> : <strong>{view.description}</strong>}
        </div>
        {!week ? <p>{view.details}</p> : week.days.length ? <ForecastDays days={week.days} /> : <p>Daily forecast unavailable</p>}
        {view.action && <button type="button" className="daybreak-enable" onClick={enable}>{view.action}</button>}
        {status !== 'idle' && <button type="button" className="daybreak-disable" onClick={() => {
          if (window.confirm('Turn off local weather on this computer?')) disable();
        }}>Turn off local weather</button>}
        {weather && <a className="daybreak-credit" href={credit.url} rel="noreferrer" target="_blank" aria-label={credit.label}
          onClick={event => { event.preventDefault(); void window.botkins.openLink(credit.url); }}>{credit.short}</a>}
      </>}
    </dialog>
  </section>;
}
