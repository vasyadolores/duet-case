import fs from 'node:fs';
import { get } from 'node:https';
import { isIPv4 } from 'node:net';
import path from 'node:path';
import type { RouteGuardView } from '../../shared/types.js';
import { writeSettingsJson } from '../project/settings.js';

const NEEDS_CHECK = 'Маршрут проверяется перед отправкой.';
const SLEEP = 'Проверка сброшена после сна. Повторите запрос после пробуждения.';
const BAD_SETTINGS = 'Настройки защищённого запуска не читаются. Укажите IPv4 заново.';
const UNREACHABLE = 'Не удалось проверить внешний IPv4. Новый запрос приостановлен.';
const MISMATCH = 'Внешний IPv4 отличается от ожидаемого. Новый запрос приостановлен.';

export class RouteGuard {
  private readonly file: string;
  private view: RouteGuardView = { expectedIp: null, state: 'off', reason: null };
  private revision = 0;
  private suspended = false;
  private pending: Promise<void> | undefined;

  constructor(
    dir: string,
    private readonly onChange: (view: RouteGuardView) => void,
    private readonly lookup: () => Promise<string> = publicIpv4
  ) {
    this.file = path.join(dir, 'route-guard.json');
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (!raw || typeof raw !== 'object' || !('expectedIp' in raw)) throw new Error(BAD_SETTINGS);
      if (raw.expectedIp === null) return;
      if (typeof raw.expectedIp !== 'string' || !isIPv4(raw.expectedIp)) throw new Error(BAD_SETTINGS);
      this.view = { expectedIp: raw.expectedIp, state: 'unchecked', reason: NEEDS_CHECK };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.view = { expectedIp: null, state: 'blocked', reason: BAD_SETTINGS };
      }
    }
  }

  getView(): RouteGuardView {
    return { ...this.view };
  }

  configure(expectedIp: string | null): RouteGuardView {
    if (expectedIp !== null && !isIPv4(expectedIp)) throw new Error('Введите IPv4, например 203.0.113.10.');
    try {
      writeSettingsJson(this.file, { expectedIp });
    } catch {
      throw new Error('Не удалось сохранить настройки защищённого запуска.');
    }
    this.invalidate();
    this.update(expectedIp === null
      ? { expectedIp, state: 'off', reason: null }
      : { expectedIp, state: 'unchecked', reason: NEEDS_CHECK });
    return this.getView();
  }

  setSuspended(suspended: boolean): void {
    this.suspended = suspended;
    this.invalidate();
    if (this.view.expectedIp !== null) {
      this.update({ ...this.view, state: 'unchecked', reason: suspended ? SLEEP : NEEDS_CHECK });
    }
  }

  requireRoute(): Promise<void> | undefined {
    const { expectedIp, state, reason } = this.view;
    if (state === 'off') return;
    if (expectedIp === null) return Promise.reject(new Error(reason ?? BAD_SETTINGS));
    if (this.suspended) return Promise.reject(new Error(SLEEP));
    if (!this.pending) {
      const revision = this.revision;
      this.pending = this.verify(expectedIp, revision).finally(() => {
        if (this.revision === revision) this.pending = undefined;
      });
    }
    return this.pending;
  }

  private async verify(expectedIp: string, revision: number): Promise<void> {
    this.update({ expectedIp, state: 'checking', reason: null });
    let reason: string | null = null;
    try {
      const ip = await this.lookup();
      if (!isIPv4(ip)) reason = UNREACHABLE;
      else if (ip !== expectedIp) reason = MISMATCH;
    } catch {
      reason = UNREACHABLE;
    }
    if (revision !== this.revision) throw new Error('Проверка маршрута сброшена. Повторите запрос.');
    this.update({ expectedIp, state: reason ? 'blocked' : 'verified', reason });
    if (reason) throw new Error(reason);
  }

  private invalidate(): void {
    this.revision++;
    this.pending = undefined;
  }

  private update(view: RouteGuardView): void {
    this.view = view;
    this.onChange(this.getView());
  }
}

function publicIpv4(): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = get('https://api.ipify.org', {
      family: 4,
      agent: false,
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(4000),
      headers: { Accept: 'text/plain', 'Cache-Control': 'no-cache' }
    }, (res) => {
      res.on('error', reject);
      if (res.statusCode !== 200) {
        res.destroy();
        reject(new Error('Проверка IPv4 недоступна.'));
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > 64) {
          res.destroy();
          reject(new Error('Некорректный ответ проверки IPv4.'));
        }
      });
      res.on('end', () => resolve(body.trim()));
    });
    req.on('error', reject);
  });
}
