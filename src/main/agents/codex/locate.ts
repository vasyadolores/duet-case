import fs from 'node:fs';
import path from 'node:path';

/**
 * Поиск установленного codex.exe. Ничего не устанавливает и не меняет.
 * Порядок: DASHBOARD_CODEX_PATH → codex(.exe) в PATH → копия приложения Codex
 * в %LOCALAPPDATA%\OpenAI\Codex\bin\*\ → пакет Microsoft Store.
 */
export function locateCodex(env: NodeJS.ProcessEnv = process.env): string | null {
  const isFile = (p: string) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const explicit = env.DASHBOARD_CODEX_PATH;
  if (explicit) return path.isAbsolute(explicit) && isFile(explicit) ? explicit : null;

  const names = process.platform === 'win32' ? ['codex.exe'] : ['codex'];
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const n of names) {
      const p = path.join(dir, n);
      if (isFile(p)) return p;
    }
  }

  if (process.platform === 'win32') {
    const local = env.LOCALAPPDATA;
    if (local) {
      const bin = path.join(local, 'OpenAI', 'Codex', 'bin');
      try {
        const found = fs.readdirSync(bin, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(bin, d.name, 'codex.exe'))
          .filter(isFile)
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
        if (found[0]) return found[0];
      } catch {
        // папки нет
      }
    }
    const apps = path.join(env.ProgramFiles ?? 'C:\\Program Files', 'WindowsApps');
    try {
      const pkgs = fs.readdirSync(apps).filter((n) => n.startsWith('OpenAI.Codex_')).sort().reverse();
      for (const p of pkgs) {
        const exe = path.join(apps, p, 'app', 'resources', 'codex.exe');
        if (isFile(exe)) return exe;
      }
    } catch {
      // перечисление WindowsApps обычно запрещено — это не ошибка
    }
  }
  return null;
}
