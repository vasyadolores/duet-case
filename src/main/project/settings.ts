import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Локальные настройки приложения — файл в папке данных пользователя Electron
// (%APPDATA%\dashboard), а не в репозитории. Запись атомарная: временный файл
// в той же папке, сброс на диск, затем замена. Повреждённый файл не мешает
// запуску: он откладывается в сторону, а настройки начинаются заново.

export interface AppSettings {
  version: 1;
  /** Выбранная папка проекта (полный путь) или null. */
  projectPath: string | null;
}

export const DEFAULT_SETTINGS: AppSettings = { version: 1, projectPath: null };
const MAX_PATH_LENGTH = 32_767;

export interface LoadResult {
  settings: AppSettings;
  /** Пояснение, если файл был повреждён и отложен. */
  notice: string | null;
}

function parse(raw: string): AppSettings | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.version !== 1) return null;
  const p = o.projectPath;
  if (p !== null && (typeof p !== 'string' || p.length === 0 || p.length > MAX_PATH_LENGTH || !path.isAbsolute(p))) return null;
  return { version: 1, projectPath: p };
}

export class SettingsStore {
  readonly file: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'settings.json');
  }

  load(): LoadResult {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { settings: { ...DEFAULT_SETTINGS }, notice: null };
      return { settings: { ...DEFAULT_SETTINGS }, notice: `Настройки не прочитаны (${(err as NodeJS.ErrnoException).code ?? String(err)}); используются значения по умолчанию.` };
    }
    const parsed = parse(raw);
    if (parsed) return { settings: parsed, notice: null };
    // Повреждённый файл не удаляется: он переименовывается рядом, чтобы его можно было посмотреть.
    const aside = `${this.file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(this.file, aside);
      return { settings: { ...DEFAULT_SETTINGS }, notice: `Файл настроек повреждён и отложен как ${path.basename(aside)}. Выберите папку проекта заново.` };
    } catch {
      return { settings: { ...DEFAULT_SETTINGS }, notice: 'Файл настроек повреждён; используются значения по умолчанию.' };
    }
  }

  /** Атомарная запись: временный файл → fsync → rename поверх прежнего. */
  save(settings: AppSettings): void {
    writeSettingsJson(this.file, settings);
  }
}

export function writeSettingsJson(file: string, settings: object): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${randomBytes(6).toString('hex')}`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeSync(fd, JSON.stringify(settings, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}
