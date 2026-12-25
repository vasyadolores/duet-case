import { useEffect, useState } from 'react';
import type { RouteGuardView } from '../shared/types';

const STATUS: Record<RouteGuardView['state'], string> = {
  off: 'Выключен',
  unchecked: 'Не проверен',
  checking: 'Проверяется…',
  verified: 'IPv4 совпал при последней проверке',
  blocked: 'Отправка приостановлена'
};

export function RouteGuardControl({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  const [view, setView] = useState<RouteGuardView | null>(null);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const off = window.dashboard.onRouteGuard(setView);
    window.dashboard.getRouteGuard().then(setView).catch(() => setError('Не удалось прочитать настройки.'));
    return off;
  }, []);

  async function act(action: () => Promise<RouteGuardView>) {
    setBusy(true);
    setError('');
    try {
      setView(await action());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button type="button" className="btn gh sm route-button" aria-expanded={open}
        data-state={view?.state} title={view ? STATUS[view.state] : 'Защищённый запуск'}
        onClick={(e) => {
          e.stopPropagation();
          if (!open) {
            setInput(view?.expectedIp ?? '');
            setError('');
          }
          onToggle();
        }}>
        <span className={'lamp ' + (view?.state === 'verified' ? 'ok' : view?.state === 'blocked' ? 'warn' : 'off')} aria-hidden="true" />
        Маршрут
      </button>
      {open && <section className="pop route-pop" aria-label="Защищённый запуск" onClick={(e) => e.stopPropagation()}>
        <strong>Защищённый запуск</strong>
        <p role="status">{view && STATUS[view.state]}{view?.reason && ' · ' + view.reason}</p>
        <form onSubmit={(e) => {
          e.preventDefault();
          void act(async () => {
            await window.dashboard.configureRouteGuard(input.trim());
            return window.dashboard.checkRouteGuard();
          });
        }}>
          <label htmlFor="route-ip">Ожидаемый внешний IPv4</label>
          <input id="route-ip" value={input} onChange={(e) => setInput(e.target.value)}
            type="text" inputMode="decimal" maxLength={15} required autoComplete="off" />
          <div className="route-actions">
            <button className="btn gh sm" type="submit" disabled={busy || !input.trim() || input.trim() === view?.expectedIp}>
              {view?.expectedIp ? 'Сохранить' : 'Включить'}
            </button>
            {view?.expectedIp && <button className="btn gh sm" type="button" disabled={busy}
              onClick={() => void act(window.dashboard.checkRouteGuard)}>Проверить</button>}
            {view && view.state !== 'off' && <button className="btn gh sm" type="button" disabled={busy}
              onClick={() => void act(() => window.dashboard.configureRouteGuard(null))}>Выключить</button>}
          </div>
        </form>
        {error && <p role="alert">{error}</p>}
        <p className="route-note">«Дуэт» сверяет IPv4 через ipify перед отправкой. VPN и сетевые настройки проверка не меняет.</p>
      </section>}
    </>
  );
}
