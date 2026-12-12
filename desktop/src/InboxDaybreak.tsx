import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { CloudRain, CloudSnow, CloudLightning, Cloud, Moon, Sun, MapPin, X } from 'lucide-react';
import { memberTeam } from './teamAccess';
import type { State } from './types';
import { observeVisibleAnimation } from './visibleAnimation';
import { inboxHeader } from './shared/inboxSky';
import { INBOX_WEATHER_CREDIT } from './shared/inboxWeather';
import { InboxCoast } from './InboxCoast';
import { useInboxWeather } from './useInboxWeather';
import './inboxDaybreak.css';

export function InboxDaybreak({ state, children }: { state: State; children?: ReactNode }) {
  const el = useRef<HTMLElement>(null);
  const sheet = useRef<HTMLDialogElement>(null);
  const [showing, setShowing] = useState(false);
  const [moving, setMoving] = useState(false);
  const [now, setNow] = useState(Date.now);
  useEffect(() => observeVisibleAnimation(el.current, (play, visible) => {
    setMoving(play === 'running');
    setShowing(visible);
  }), []);
  useEffect(() => {
    if (!showing) return;
    const tick = () => setNow(Date.now());
    tick();
    const id = window.setInterval(tick, 30000);
    return () => window.clearInterval(id);
  }, [showing]);
  const { status, weather, enable, disable } = useInboxWeather(showing);
  const name = memberTeam(state)?.me.name || state.profile?.profile?.name;
  const zone = state.settings?.timezones?.home;
  const view = useMemo(() => inboxHeader(now, zone, name, weather, status), [now, zone, name, weather, status]);
  const { frame } = view;
  const Icon = !weather ? MapPin : frame.storm ? CloudLightning : frame.snow ? CloudSnow : frame.rain ? CloudRain :
    frame.cloud > 0.5 || frame.fog ? Cloud : frame.daylight < 0.5 ? Moon : Sun;
  return <section className="daybreak" ref={el} aria-label="Today">
    <div className="daybreak-art" aria-hidden="true">
      <InboxCoast frame={frame} active={moving && state.settings?.appearance?.avatarAnimations !== false} />
    </div>
    <div className="daybreak-actions">{children}</div>
    <div className="daybreak-date">{view.date}</div>
    <h1>{view.title}</h1>
    <button type="button" className="daybreak-weather" aria-haspopup="dialog" onClick={() => sheet.current?.showModal()}>
      <Icon size={18} aria-hidden="true" />{view.description}
    </button>
    {weather && <button type="button" className="daybreak-credit" onClick={() => void window.botkins.openLink(INBOX_WEATHER_CREDIT.url)}>{INBOX_WEATHER_CREDIT.label}</button>}
    <dialog ref={sheet} className="daybreak-sheet" aria-label="Local weather">
      <button type="button" aria-label="Close" className="daybreak-close" onClick={() => sheet.current?.close()}><X size={18} /></button>
      <h2>Local weather</h2>
      <strong>{view.description}</strong>
      <p>{view.details}</p>
      {view.action && <button type="button" className="daybreak-enable" onClick={() => { sheet.current?.close(); enable(); }}>{view.action}</button>}
      {status !== 'idle' && <button type="button" onClick={disable}>Turn off local weather</button>}
      <button type="button" className="daybreak-credit" onClick={() => void window.botkins.openLink(INBOX_WEATHER_CREDIT.url)}>{INBOX_WEATHER_CREDIT.label}</button>
    </dialog>
  </section>;
}
