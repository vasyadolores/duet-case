import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const WORK_DIR_PREFIX = 'dashboard-check-';

/**
 * Разрешает работу только во временной папке проверки: непосредственно внутри
 * системной временной папки, с префиксом dashboard-check-, и только если
 * текущая папка процесса совпадает с ней.
 */
export function requireWorkDir(raw: string | undefined): string {
  if (!raw) throw new Error('Не указана временная папка');
  const dir = fs.realpathSync(path.resolve(raw));
  const tmp = fs.realpathSync(os.tmpdir());
  const same = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!same(path.dirname(dir), tmp) || !path.basename(dir).startsWith(WORK_DIR_PREFIX)) {
    throw new Error(`Папка вне временной области проверки: ${dir}`);
  }
  if (!same(fs.realpathSync(process.cwd()), dir)) throw new Error('Текущая папка процесса не совпадает с папкой проверки');
  return dir;
}

export function argValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

export function intArg(args: string[], name: string, min: number, max: number, fallback: number): number {
  const v = argValue(args, name);
  if (v === undefined) return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`Недопустимое значение ${name}`);
  return n;
}
