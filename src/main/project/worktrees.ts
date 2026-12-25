import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CopyRole, GitInfo, LastRunView, WorktreeCopyView, WorktreesView } from '../../shared/types.js';
import { filterDrivers, readGitInfo, type GitRunner, type RunResult } from './git.js';
import type { JobGitRunner } from './gitJob.js';

// Две рабочие копии Git (worktree) выбранного проекта от одного исходного
// коммита: «выполнение» (Клод) и «проверка» (Коди). Это отдельные папки на
// диске, а не изоляция файлов: агенты в них пока не работают.
//
// Создание не запускает команды из настроек проекта: пустой каталог hooks
// (-c core.hooksPath), выключенные фильтры (-c filter.<имя>.*=), без
// подмодулей. Git-процессы — через объект задания (JobGitRunner). Ничего не
// удаляется автоматически: ни копии, ни ветки; без reset/clean/prune/force.

export const ROLES: CopyRole[] = ['execution', 'review'];

export interface PairRecord {
  id: string;
  /** Корень исходного репозитория (как выбран пользователем). */
  repo: string;
  baseBranch: string;
  baseCommit: string;
  createdAt: string;
  /** preparing — подготовка не завершена (в том числе прервана закрытием); partial — сбой; ready — обе копии созданы. */
  state: 'preparing' | 'partial' | 'ready';
  copies: Record<CopyRole, { path: string; branch: string }>;
  lastError: string | null;
}

interface PairFile {
  version: 1;
  pairs: Record<string, PairRecord>;
}

/** Ключ репозитория: полный путь без учёта регистра и вида косой черты. */
export const pathKey = (p: string) => path.resolve(p.replace(/\//g, '\\')).toLowerCase();
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
const short = (sha: string) => sha.slice(0, 7);

/** Сведения о парах — отдельный файл в папке данных приложения, атомарная запись. */
export class PairStore {
  readonly file: string;
  constructor(dir: string) {
    this.file = path.join(dir, 'worktrees.json');
  }

  load(): PairFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as PairFile;
      if (v && v.version === 1 && typeof v.pairs === 'object' && v.pairs !== null) return v;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, pairs: {} };
    }
    // Повреждённый файл откладывается, а не удаляется: сведения о созданных копиях можно восстановить вручную.
    try {
      fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
    } catch {
      // нечего откладывать
    }
    return { version: 1, pairs: {} };
  }

  get(repo: string): PairRecord | null {
    return this.load().pairs[pathKey(repo)] ?? null;
  }

  put(rec: PairRecord): void {
    const data = this.load();
    data.pairs[pathKey(rec.repo)] = rec;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(data, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
}

type Assessment =
  | { ok: true; toplevel: string; branch: string; commit: string; drivers: string[] }
  | { ok: false; reason: string; branch: string | null; commit: string | null };

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const gitError = (r: RunResult, what: string) =>
  r.error?.code === 'ENOENT' ? 'Git не установлен или не найден в PATH.'
    : r.error?.code === 'ETIMEDOUT' ? `Git не ответил вовремя (${what}).`
      : r.error?.code === 'EABORTED' ? 'Подготовка остановлена: приложение закрывается.'
        : `Ошибка Git (${what})${lines(r.stderr)[0] ? ': ' + lines(r.stderr)[0] : ''}.`;

/**
 * Можно ли готовить рабочие копии: обычный репозиторий, выбранный по корню, с
 * коммитом, на обычной ветке, в чистом и полностью определённом состоянии, без
 * незавершённых операций Git и без фильтров, которые нельзя безопасно выключить.
 */
export async function assessRepo(dir: string, run: GitRunner, known?: GitInfo): Promise<Assessment> {
  const info = known ?? (await readGitInfo(dir, run));
  if (info.state !== 'repo') return { ok: false, reason: info.message, branch: null, commit: null };
  const branch = info.branch;
  const commitRun = await run(['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const commit = commitRun.code === 0 ? lines(commitRun.stdout)[0] ?? null : null;
  const no = (reason: string): Assessment => ({ ok: false, reason, branch, commit });
  if (!samePath(info.toplevel, dir)) return no(`Выбрана папка внутри репозитория. Для подготовки выберите корень репозитория: ${info.toplevel.replace(/\//g, '\\')}.`);
  const dirs = await run(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir', '--is-bare-repository']);
  if (dirs.code !== 0) return no(gitError(dirs, 'rev-parse'));
  const [gitDir, commonDir, bare] = lines(dirs.stdout);
  if (bare === 'true') return no('Это репозиторий без рабочей папки (bare).');
  if (!gitDir || !commonDir || !samePath(gitDir, commonDir)) return no('Выбрана дополнительная рабочая копия (worktree), а не основной репозиторий. Выберите основную папку репозитория.');
  if (info.unborn || !commit) return no('В репозитории ещё нет коммитов.');
  if (branch === null) return no('Отсоединённый HEAD (detached): переключитесь на обычную ветку.');
  if (info.unverified) return no(`Состояние файлов определено не полностью: ${info.unverified}.`);
  if (info.changes > 0) return no(`Есть незакоммиченные изменения (${info.changes}). На этом этапе нужна чистая рабочая папка.`);
  const ops: [string, string][] = [
    ['MERGE_HEAD', 'слияние'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['BISECT_LOG', 'bisect'],
    ['rebase-merge', 'перебазирование'], ['rebase-apply', 'перебазирование или am'], ['sequencer', 'серия cherry-pick/revert'], ['index.lock', 'другая команда Git (index.lock)']
  ];
  const pending = ops.filter(([f]) => fs.existsSync(path.join(gitDir, f))).map(([, what]) => what);
  if (pending.length) return no(`Не завершена операция Git: ${[...new Set(pending)].join(', ')}.`);
  const drivers = await filterDrivers(dir, run);
  if ('error' in drivers) return no(drivers.error.state === 'repo' ? 'Ошибка Git (config).' : drivers.error.message);
  if (drivers.unsafe.length) return no(`В настройках есть фильтры Git, которые нельзя безопасно выключить (${drivers.unsafe.join(', ')}).`);
  return { ok: true, toplevel: dir, branch, commit, drivers: drivers.all };
}

interface WorktreeEntry {
  path: string;
  head: string | null;
  branch: string | null;
  prunable: boolean;
}

function parseWorktreeList(out: string): WorktreeEntry[] {
  const list: WorktreeEntry[] = [];
  for (const block of out.split(/\r?\n\r?\n/)) {
    const e: WorktreeEntry = { path: '', head: null, branch: null, prunable: false };
    for (const l of block.split(/\r?\n/)) {
      if (l.startsWith('worktree ')) e.path = l.slice(9);
      else if (l.startsWith('HEAD ')) e.head = l.slice(5);
      else if (l.startsWith('branch ')) e.branch = l.slice(7);
      else if (l === 'prunable' || l.startsWith('prunable ')) e.prunable = true;
    }
    if (e.path) list.push(e);
  }
  return list;
}

/** Фактическое состояние копий пары по данным Git и диска (только чтение). */
export async function inspectPair(rec: PairRecord, run: GitRunner): Promise<{ copies: WorktreeCopyView[]; error: string | null }> {
  const listRun = await run(['-C', rec.repo, 'worktree', 'list', '--porcelain']);
  if (listRun.code !== 0) {
    const reason = gitError(listRun, 'worktree list');
    return { error: reason, copies: ROLES.map((role) => ({ role, ...rec.copies[role], state: 'error', detail: reason, head: null })) };
  }
  const list = parseWorktreeList(listRun.stdout);
  const copies: WorktreeCopyView[] = [];
  for (const role of ROLES) {
    const c = rec.copies[role];
    const entry = list.find((e) => samePath(e.path, c.path));
    const exists = fs.existsSync(c.path);
    const tipRun = await run(['-C', rec.repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${c.branch}^{commit}`]);
    const tip = tipRun.code === 0 ? lines(tipRun.stdout)[0] ?? null : null;
    let view: WorktreeCopyView;
    if (entry && (!exists || entry.prunable)) {
      view = { role, ...c, state: 'missing', head: entry.head, detail: 'Копия зарегистрирована в репозитории, но её папки нет. Dashboard не выполняет git worktree prune.' };
    } else if (entry && entry.branch !== `refs/heads/${c.branch}`) {
      view = { role, ...c, state: 'wrong_branch', head: entry.head, detail: `В копии другая ветка (${entry.branch?.replace('refs/heads/', '') ?? 'отсоединённый HEAD'}).` };
    } else if (entry) {
      view = {
        role, ...c, state: 'ok', head: entry.head,
        detail: entry.head === rec.baseCommit ? `На исходном коммите ${short(rec.baseCommit)}.` : `Ветка продвинулась: сейчас ${short(entry.head ?? '')}, исходный ${short(rec.baseCommit)}.`
      };
    } else if (exists) {
      view = { role, ...c, state: 'not_registered', head: null, detail: 'Папка существует, но это не рабочая копия этого репозитория. Dashboard её не трогает.' };
    } else if (tip) {
      view = tip === rec.baseCommit
        ? { role, ...c, state: 'branch_only', head: tip, detail: 'Ветка создана, рабочей копии нет.' }
        : { role, ...c, state: 'wrong_branch', head: tip, detail: `Ветка создана, рабочей копии нет, и ветка уже не на исходном коммите (${short(tip)}).` };
    } else {
      view = { role, ...c, state: 'not_created', head: null, detail: 'Не создана.' };
    }
    copies.push(view);
  }
  return { copies, error: null };
}

const canContinue = (copies: WorktreeCopyView[]) =>
  copies.every((c) => c.state === 'ok' || c.state === 'not_created' || c.state === 'branch_only') && copies.some((c) => c.state !== 'ok');

export interface WorktreeServiceOptions {
  store: PairStore;
  /** Папка данных Dashboard для копий (вне проекта). */
  dataDir: string;
  /** Git для подготовки — через объект задания. */
  git: JobGitRunner;
  /** Git для показа состояния панели (только чтение). */
  read: GitRunner;
  addTimeoutMs?: number;
  /** Для тестов: вызывается перед созданием каждой копии. */
  beforeCopy?: (role: CopyRole) => Promise<void>;
  /** Последний запуск задания в копии execution (журнал режима выполнения). */
  lastRun?: (repo: string) => LastRunView | null;
}

export type PrepareOutcome = { ok: true; created: CopyRole[] } | { ok: false; reason: string };

export class WorktreeService {
  private preparing: Promise<PrepareOutcome> | null = null;
  private closing = false;
  /** Пользователь остановил подготовку («Стоп»); после подтверждения можно запустить снова. */
  private cancelRequested = false;

  constructor(private readonly opt: WorktreeServiceOptions) {}

  /** Идёт подготовка или ещё не подтверждена остановка её процессов Git. */
  isBusy(): boolean {
    return this.preparing !== null || this.opt.git.busy;
  }

  /** Сведения для панели проекта: уже созданная пара или возможность её подготовить. */
  async describe(dir: string, info: GitInfo): Promise<WorktreesView> {
    const rec = this.opt.store.get(dir);
    if (rec) return this.pairView(rec, await inspectPair(rec, this.opt.read));
    const a = await assessRepo(dir, this.opt.read, info);
    if (!a.ok) return { kind: 'unavailable', reason: a.reason, baseBranch: a.branch, baseCommit: a.commit };
    return { kind: 'ready_to_prepare', baseBranch: a.branch, baseCommit: a.commit };
  }

  private pairView(rec: PairRecord, ins: { copies: WorktreeCopyView[]; error: string | null }): WorktreesView {
    const complete = ins.copies.every((c) => c.state === 'ok');
    const resumable = !complete && canContinue(ins.copies);
    let note: string | null = null;
    if (!complete) {
      const made = ins.copies.filter((c) => c.state === 'ok').map((c) => (c.role === 'execution' ? 'выполнение' : 'проверка'));
      note = `Подготовка не завершена. Создано: ${made.length ? made.join(', ') : 'ничего'}.` + (rec.lastError ? ` Последняя ошибка: ${rec.lastError}` : '');
    }
    return {
      kind: 'pair', complete, baseBranch: rec.baseBranch, baseCommit: rec.baseCommit, createdAt: rec.createdAt,
      copies: ins.copies, note,
      lastRun: this.opt.lastRun?.(rec.repo) ?? null,
      canContinue: resumable,
      continueBlocked: complete || resumable ? null
        : ins.error ?? 'Автоматически продолжить нельзя: состояние копий не совпадает с записанным. Dashboard ничего не удаляет; разберите копии и ветки вручную (git worktree list, git branch).'
    };
  }

  /** Подготовить пару (или продолжить незавершённую). Параллельный вызов отклоняется. */
  prepare(dir: string): Promise<PrepareOutcome> {
    if (this.closing) return Promise.resolve({ ok: false, reason: 'Приложение закрывается.' });
    if (this.preparing) return Promise.resolve({ ok: false, reason: 'Подготовка рабочих копий уже идёт.' });
    const p = this.doPrepare(dir).finally(() => {
      this.preparing = null;
    });
    this.preparing = p;
    return p;
  }

  /** Закрытие: остановить процессы Git подготовки и дождаться записи результата. */
  /**
   * «Стоп» во время подготовки: остановить процессы Git и дождаться записи
   * частичного результата. Перезапуск приложения не нужен: после подтверждённой
   * остановки следующая подготовка продолжит с записанного места.
   */
  async cancel(): Promise<boolean> {
    if (!this.preparing) return !this.opt.git.busy;
    this.cancelRequested = true;
    const stopped = await this.opt.git.abortAll();
    await this.preparing.catch(() => undefined);
    const resumed = stopped && this.opt.git.resume();
    if (resumed) this.cancelRequested = false;
    return resumed;
  }

  async shutdown(): Promise<boolean> {
    this.closing = true;
    const stopped = await this.opt.git.abortAll();
    if (this.preparing) await this.preparing.catch(() => undefined);
    return stopped && !this.opt.git.busy;
  }

  private emptyHooksDir(): string {
    const d = path.join(this.opt.dataDir, 'empty-hooks');
    fs.mkdirSync(d, { recursive: true });
    if (fs.readdirSync(d).length !== 0) throw new Error(`Каталог ${d} должен быть пустым — в нём не должно быть хуков.`);
    return d;
  }

  private async doPrepare(dir: string): Promise<PrepareOutcome> {
    const run = this.opt.git.runner();
    const add = this.opt.git.runner(this.opt.addTimeoutMs ?? 120_000);
    // Повторная проверка состояния непосредственно перед созданием.
    const a = await assessRepo(dir, run);
    if (this.cancelRequested) return { ok: false, reason: 'Подготовка остановлена до изменений в Git.' };
    if (!a.ok) return { ok: false, reason: a.reason };

    let rec = this.opt.store.get(dir);
    if (rec) {
      const ins = await inspectPair(rec, run);
      if (ins.copies.every((c) => c.state === 'ok')) return { ok: true, created: [] }; // уже готово — без дубликатов
      if (!canContinue(ins.copies)) return { ok: false, reason: ins.error ?? 'Продолжить нельзя: состояние копий не совпадает с записанным. Dashboard ничего не удаляет.' };
    } else {
      rec = await this.newRecord(dir, a, run);
      if (!rec) return { ok: false, reason: 'Не удалось подобрать свободные имена веток и папок.' };
    }
    rec.state = 'preparing';
    rec.lastError = null;
    this.opt.store.put(rec);

    let hooks: string;
    try {
      hooks = this.emptyHooksDir();
    } catch (err) {
      return this.fail(rec, String((err as Error).message));
    }
    const protect = [
      '-c', `core.hooksPath=${hooks}`, '-c', 'submodule.recurse=false',
      ...a.drivers.flatMap((n) => ['-c', `filter.${n}.clean=`, '-c', `filter.${n}.smudge=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`])
    ];
    const created: CopyRole[] = [];
    for (const role of ROLES) {
      const ins = await inspectPair(rec, run);
      const cur = ins.copies.find((c) => c.role === role)!;
      if (cur.state === 'ok') continue;
      if (this.opt.beforeCopy) await this.opt.beforeCopy(role);
      if (this.closing || this.cancelRequested) return this.fail(rec, 'Подготовка прервана закрытием приложения.');
      const c = rec.copies[role];
      fs.mkdirSync(path.dirname(c.path), { recursive: true });
      // От зафиксированного коммита; если ветка уже создана прежней попыткой (на том же коммите) — без -b.
      const args = cur.state === 'branch_only'
        ? [...protect, '-C', rec.repo, 'worktree', 'add', c.path, c.branch]
        : [...protect, '-C', rec.repo, 'worktree', 'add', '-b', c.branch, c.path, rec.baseCommit];
      const r = await add(args);
      if (r.code !== 0) return this.fail(rec, `${role === 'execution' ? 'Копия выполнения' : 'Копия проверки'}: ${gitError(r, 'worktree add')}`);
      const after = (await inspectPair(rec, run)).copies.find((x) => x.role === role)!;
      if (after.state !== 'ok' || after.head !== rec.baseCommit) {
        return this.fail(rec, `${role === 'execution' ? 'Копия выполнения' : 'Копия проверки'} создана не так, как ожидалось: ${after.detail}`);
      }
      created.push(role);
    }
    rec.state = 'ready';
    rec.lastError = null;
    this.opt.store.put(rec);
    return { ok: true, created };
  }

  private fail(rec: PairRecord, reason: string): PrepareOutcome {
    // При закрытии ошибки отменённых команд Git ничего не говорят о копиях: их
    // фактическое состояние сверяется после перезапуска.
    if (this.closing) reason = 'Подготовка прервана закрытием приложения. Фактическое состояние копий проверяется по Git при следующем открытии.';
    else if (this.cancelRequested) reason = 'Подготовка остановлена. Следующее задание продолжит её с того же места.';
    rec.state = 'partial';
    rec.lastError = reason;
    this.opt.store.put(rec);
    return { ok: false, reason };
  }

  /** Новая пара: уникальные ветки и папки, которых ещё нет; исходный коммит зафиксирован. */
  private async newRecord(dir: string, a: Extract<Assessment, { ok: true }>, run: GitRunner): Promise<PairRecord | null> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const id = randomBytes(4).toString('hex');
      const copies = {
        execution: { path: path.join(this.opt.dataDir, id, 'execution'), branch: `dashboard-${id}-execution` },
        review: { path: path.join(this.opt.dataDir, id, 'review'), branch: `dashboard-${id}-review` }
      };
      if (fs.existsSync(path.join(this.opt.dataDir, id))) continue;
      let taken = false;
      for (const role of ROLES) {
        const r = await run(['-C', dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${copies[role].branch}`]);
        if (r.code === 0) taken = true;
      }
      if (taken) continue;
      return { id, repo: dir, baseBranch: a.branch, baseCommit: a.commit, createdAt: new Date().toISOString(), state: 'preparing', copies, lastError: null };
    }
    return null;
  }
}
