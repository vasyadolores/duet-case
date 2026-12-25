import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GitInfo } from '../../shared/types.js';

// Только чтение состояния Git выбранной папки. Git запускается без оболочки,
// отдельными аргументами, с ограничением времени. Ничего не меняется:
// --no-optional-locks (и GIT_OPTIONAL_LOCKS=0) запрещают `git status`
// обновлять индекс; core.fsmonitor выключен, чтобы не запускалась команда из
// настроек репозитория; команды фильтров (filter.*.clean / .process) выключены
// на время чтения; подмодули не обходятся; safe.directory не добавляется.

const TIMEOUT_MS = 10_000;
const MAX_OUTPUT = 4 * 1024 * 1024;

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: NodeJS.ErrnoException & { killed?: boolean };
}

export interface GitRunner {
  (args: string[]): Promise<RunResult>;
}

export function gitRunner(gitPath = 'git', env: NodeJS.ProcessEnv = process.env): GitRunner {
  const gitEnv: NodeJS.ProcessEnv = { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' };
  return (args) => new Promise((resolve) => {
    execFile(gitPath, ['-c', 'core.fsmonitor=false', ...args], {
      shell: false, windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env: gitEnv, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      const e = error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
      resolve({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout), stderr: String(stderr), ...(e ? { error: e } : {}) });
    });
  });
}

const firstLine = (s: string) => s.trim().split(/\r?\n/)[0]?.trim() ?? '';

function failure(r: RunResult, what: string): GitInfo {
  if (r.error?.code === 'ENOENT') return { state: 'no_git', message: 'Git не установлен или не найден в PATH.' };
  if (r.error?.killed) return { state: 'error', message: `Git не ответил за ${TIMEOUT_MS / 1000} с (${what}).` };
  if (r.error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return { state: 'error', message: `Слишком большой вывод Git (${what}).` };
  const err = firstLine(r.stderr);
  if (/dubious ownership/i.test(r.stderr)) {
    return { state: 'error', message: 'Git отказывается работать с папкой: владелец папки — другой пользователь (safe.directory). Исключение автоматически не добавляется.' };
  }
  return { state: 'error', message: `Ошибка Git (${what})${err ? ': ' + err : ''}.` };
}

/** Состояние Git папки: репозиторий или нет, ветка (или отсоединённый HEAD), незакоммиченные изменения. */
export async function readGitInfo(dir: string, run: GitRunner = gitRunner()): Promise<GitInfo> {
  const version = await run(['--version']);
  if (version.code !== 0) return failure(version, 'git --version');

  const top = await run(['-C', dir, 'rev-parse', '--show-toplevel']);
  if (top.code !== 0) {
    if (/not a git repository/i.test(top.stderr)) return { state: 'not_repo', message: 'Git не настроен: папка не является Git-репозиторием.' };
    return failure(top, 'rev-parse');
  }
  const toplevel = firstLine(top.stdout);

  let branch: string | null = null;
  let detachedAt: string | null = null;
  let unborn = false;
  const sym = await run(['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (sym.code === 0) {
    branch = firstLine(sym.stdout);
  } else if (sym.code !== 1) {
    return failure(sym, 'symbolic-ref');
  }
  const head = await run(['-C', dir, 'rev-parse', '--verify', '--quiet', '--short', 'HEAD']);
  if (head.code === 0) {
    if (branch === null) detachedAt = firstLine(head.stdout);
  } else if (branch !== null) {
    unborn = true; // ветка без коммитов
  } else {
    return failure(head, 'rev-parse HEAD');
  }

  // Фильтры Git (filter.<имя>.clean / .process) — команды из настроек; status
  // запускает их для изменённых файлов. При просмотре они выключаются только
  // для этих команд (-c), настройки репозитория и глобальные не меняются.
  const drivers = await filterDrivers(dir, run);
  if ('error' in drivers) return drivers.error;
  if (drivers.unsafe.length) {
    return {
      state: 'repo', toplevel, branch, detachedAt, unborn, changes: 0,
      unverified: `в настройках есть фильтры Git с именами, которые нельзя безопасно выключить (${drivers.unsafe.join(', ')}); изменения не проверялись`
    };
  }
  const neutral = drivers.all.flatMap((n) => ['-c', `filter.${n}.clean=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`]);

  // Файлы, к которым применяются фильтры с командами: без фильтра их состояние не определить.
  const filtered = new Set<string>();
  const applied: string[] = [];
  const notes: string[] = [];
  let manyFiltered = false;
  for (const name of drivers.active) {
    const files = await run([...neutral, '-C', toplevel, 'ls-files', '-z', '--', `:(attr:filter=${name})`]);
    if (files.error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      manyFiltered = true;
      applied.push(name);
      continue;
    }
    if (files.code !== 0) return failure(files, 'ls-files');
    const list = files.stdout.split('\0').filter(Boolean);
    if (list.length) applied.push(name);
    for (const f of list) filtered.add(f);
  }
  if (applied.length) {
    notes.push(`файлы с фильтрами Git (${applied.join(', ')}: ${manyFiltered ? 'много' : filtered.size}) не проверены — команды фильтров при просмотре не запускаются`);
  }
  // Подмодули не обходятся: в них Git работал бы со своими настройками и фильтрами.
  if (fs.existsSync(path.join(toplevel, '.gitmodules'))) notes.push('изменения внутри подмодулей не проверяются');

  const status = await run([...neutral, '-C', toplevel, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=all']);
  if (status.code !== 0) return failure(status, 'status');
  let changes = 0;
  const entries = status.stdout.split('\0');
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.length < 4) continue;
    const xy = e.slice(0, 2);
    if (/[RC]/.test(xy)) i++; // за переименованием следует прежний путь
    // Изменение в файле с фильтром недостоверно без фильтра — не считается.
    if (!manyFiltered && !filtered.has(e.slice(3))) changes++;
  }

  return { state: 'repo', toplevel, branch, detachedAt, unborn, changes, unverified: notes.length ? notes.join('; ') : null };
}

const FILTER_VARS = new Set(['clean', 'smudge', 'process', 'required']);
/** Имя драйвера, которое можно передать в -c и в описание пути без экранирования. */
const SAFE_DRIVER = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Драйверы фильтров из всех уровней настроек Git (только чтение настроек).
 * all — все упомянутые имена (выключаются на время команд), active — с командой
 * clean или process, unsafe — имена, которые нельзя безопасно выключить через -c.
 */
export async function filterDrivers(dir: string, run: GitRunner): Promise<{ all: string[]; active: string[]; unsafe: string[] } | { error: GitInfo }> {
  const r = await run(['-C', dir, 'config', '-z', '--get-regexp', '^filter\\.']);
  if (r.code === 1) return { all: [], active: [], unsafe: [] }; // фильтров нет
  if (r.code !== 0) return { error: failure(r, 'config') };
  const all = new Set<string>();
  const active = new Set<string>();
  const unsafe = new Set<string>();
  for (const entry of r.stdout.split('\0').filter(Boolean)) {
    const nl = entry.indexOf('\n');
    const key = nl < 0 ? entry : entry.slice(0, nl);
    const value = nl < 0 ? '' : entry.slice(nl + 1);
    const dot = key.lastIndexOf('.');
    const name = key.slice('filter.'.length, dot);
    const v = key.slice(dot + 1).toLowerCase();
    if (!FILTER_VARS.has(v) || name.length === 0) continue;
    if (!SAFE_DRIVER.test(name)) {
      unsafe.add(name.slice(0, 40));
      continue;
    }
    all.add(name);
    if ((v === 'clean' || v === 'process') && value.trim().length > 0) active.add(name);
  }
  return { all: [...all], active: [...active], unsafe: [...unsafe] };
}
