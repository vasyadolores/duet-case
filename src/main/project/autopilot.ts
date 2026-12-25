import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EXEC_TOOLS, PROTECTED_DIRS, PROTECTED_FILES } from '../agents/claude/execPolicy.js';
import type { ProjectIdentityRecord } from './accept.js';
import { pathKey } from './worktrees.js';

// Автопилот проекта (задача 11): после проверки Коди без замечаний Dashboard сам
// переносит изменения задания в основную папку. Коммиты и публикация не выполняются.
// Разрешение — локально, привязано к идентичности проекта (реальный корень, папка Git,
// корневые коммиты) и к точному объёму прав; при смене проекта или изменении прав оно
// не действует. Действует только на задания, начатые после включения.

/** Объём прав автопилота: если меняются права выполнения или переноса, нужно новое подтверждение. */
export const AUTOPILOT_SCOPE = `autopilot-v1:transfer-working-files-no-commit-no-stage-no-push:exec=${EXEC_TOOLS.join(',')}:protected=${PROTECTED_DIRS.join(',')},${PROTECTED_FILES.join(',')}`;

export interface AutopilotGrant {
  identity: ProjectIdentityRecord;
  scope: string;
  grantedAt: string;
  enabled: boolean;
  /** С какого момента включён: разрешение действует на задания, начатые после этого. */
  enabledAt: string | null;
}

const sameIdentity = (a: ProjectIdentityRecord, b: ProjectIdentityRecord) =>
  pathKey(a.root) === pathKey(b.root) && pathKey(a.common) === pathKey(b.common) && a.roots === b.roots;

export class AutopilotStore {
  readonly file: string;
  /** Файл повреждён: автопилот считается выключенным и молча не включается. */
  broken = false;

  constructor(dir: string) {
    this.file = path.join(dir, 'autopilot.json');
    this.load();
  }

  private load(): Record<string, AutopilotGrant> {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version: number; grants: Record<string, AutopilotGrant> };
      if (v && v.version === 1 && v.grants && typeof v.grants === 'object') {
        this.broken = false;
        return v.grants;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.broken = false;
        return {};
      }
    }
    this.broken = true;
    return {};
  }

  private save(grants: Record<string, AutopilotGrant>): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({ version: 1, grants }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }

  get(repo: string): AutopilotGrant | null {
    return this.load()[pathKey(repo)] ?? null;
  }

  /** Разрешение действительно для этого проекта: та же идентичность и тот же объём прав. */
  valid(repo: string, identity: ProjectIdentityRecord): boolean {
    const g = this.get(repo);
    return !!g && g.scope === AUTOPILOT_SCOPE && sameIdentity(g.identity, identity);
  }

  /** Включён и действует для этой идентичности; null — нет. */
  active(repo: string, identity: ProjectIdentityRecord): AutopilotGrant | null {
    if (this.broken) return null;
    const g = this.get(repo);
    return g && g.enabled && g.enabledAt && this.valid(repo, identity) ? g : null;
  }

  /** Подтверждённое включение: новое разрешение для этой идентичности и объёма прав. */
  grant(repo: string, identity: ProjectIdentityRecord): void {
    const grants = this.load();
    if (this.broken) throw new Error('настройка автопилота повреждена — включение не выполнено');
    const now = new Date().toISOString();
    grants[pathKey(repo)] = { identity, scope: AUTOPILOT_SCOPE, grantedAt: now, enabled: true, enabledAt: now };
    this.save(grants);
  }

  /** Включить по прежнему разрешению или выключить. Включение без действительного разрешения — нет. */
  setEnabled(repo: string, enabled: boolean): boolean {
    const grants = this.load();
    if (this.broken) return false;
    const g = grants[pathKey(repo)];
    if (!g) return !enabled;
    g.enabled = enabled;
    g.enabledAt = enabled ? new Date().toISOString() : null;
    this.save(grants);
    return true;
  }
}

export { sameIdentity };
