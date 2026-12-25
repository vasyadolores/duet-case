import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import type { AcceptView, ResultView } from '../../shared/types.js';
import { checkRelPath, diffStates, readContent, safeGitFor, walk, type ReviewStore, type ReviewVersion } from './review.js';
import type { JobGitRunner } from './gitJob.js';
import { pathKey, type PairStore } from './worktrees.js';

// Приёмка проверенной версии (задача 10): пользователь смотрит результат,
// нажимает «Принять», подтверждает — Dashboard переносит изменения именно этого
// задания из сохранённого проверенного снимка в рабочие файлы основной папки.
// Без коммита, индексации, смены ветки и отправки. Только чтение Git (без хуков,
// фильтров и внешних программ сравнения); запись — файлами, через временный файл
// и переименование. Журнал и резервные копии — до первой записи; частичный сбой
// не выдаётся за успех; восстановление сверяет содержимое перед каждым действием.

const TMP_PREFIX = '.dashboard-accept-tmp-';
const firstLine = (s: string) => s.trim().split(/\r?\n/)[0]?.trim() ?? '';
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);
/**
 * Совпадает ли содержимое с исходным: побайтно, а для текста — без учёта концов
 * строк (копии Dashboard и основная папка могут быть получены из Git с разными
 * концами строк при core.autocrlf). Основная папка дополнительно обязана быть
 * чистой по Git.
 */
function sameAsBase(current: Buffer, base: Buffer): boolean {
  if (current.equals(base)) return true;
  if (current.subarray(0, 8000).includes(0) || base.subarray(0, 8000).includes(0)) return false;
  return current.toString('latin1').replace(/\r\n/g, '\n') === base.toString('latin1').replace(/\r\n/g, '\n');
}
const inside = (child: string, parent: string) => pathKey(child) === pathKey(parent) || pathKey(child).startsWith(pathKey(parent) + '\\');

export interface AcceptFile {
  path: string;
  op: 'add' | 'modify' | 'delete';
  /** Ожидаемое содержимое основной папки до переноса (sha256; null — файла нет). */
  before: string | null;
  /** Содержимое после переноса (sha256 из проверенного снимка; null — удалить). */
  after: string | null;
  /** Резервная копия (sha256 в хранилище); null — файла не было. */
  backup: string | null;
  done: boolean;
  restored: boolean;
  /**
   * Точный путь временного файла записи этого файла (до переименования); null — нет.
   * Уборка — только по нему: совпадения имени недостаточно для принадлежности.
   */
  tmp?: string | null;
}

/** Идентичность основной папки, записанная до переноса (доработка 10.1). */
export interface ProjectIdentityRecord {
  /** Реальный путь корня (без ссылок и junction). */
  root: string;
  /** Реальный путь общей папки Git. */
  common: string;
  /** Корневые коммиты истории (через запятую, по порядку). */
  roots: string;
}

export interface AcceptEntry {
  id: string;
  versionId: string;
  repo: string;
  createdAt: string;
  updatedAt: string;
  /**
   * prepared — журнал и резервные копии записаны, файлы ещё не менялись;
   * writing — идёт запись; done — перенесено и сверено; partial — запись прервана
   * (основная папка может быть изменена частично); cancelled — отменено до записи;
   * restoring / restored / restore_stopped — восстановление.
   */
  state: 'prepared' | 'writing' | 'done' | 'partial' | 'cancelled' | 'restoring' | 'restored' | 'restore_stopped';
  message: string | null;
  head: string;
  branch: string;
  files: AcceptFile[];
  /** Папки, созданные переносом (удаляются при восстановлении, если пусты). */
  createdDirs: string[];
  /** Идентичность проекта до переноса; в записях до 10.1 нет — такие записи автоматически не восстанавливаются. */
  identity?: ProjectIdentityRecord | null;
  /** auto — по разрешению автопилота (задача 11); manual — по нажатию «Принять»; chat — по согласию на вопрос в чате (задача 14.4). */
  mode?: 'manual' | 'chat' | 'auto';
}

/**
 * Ожидаемое состояние основной папки (задача 11): что Dashboard уже перенёс и не
 * закоммичено. Основная папка = исходный коммит (HEAD) + ровно эти файлы с этим
 * содержимым (sha256; null — файл удалён). Принадлежность доказывается содержимым,
 * а не именем файла.
 */
export interface LedgerEntry {
  identity: ProjectIdentityRecord;
  head: string;
  branch: string;
  files: Record<string, string | null>;
  updatedAt: string;
}

export class MainLedger {
  readonly file: string;
  /** Файл повреждён: ожидаемое состояние неизвестно — перенос не выполняется, файл не перезаписывается. */
  broken = false;
  constructor(dir: string) {
    this.file = path.join(dir, 'main-ledger.json');
    this.load();
  }

  private load(): Record<string, LedgerEntry> {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version: number; projects: Record<string, LedgerEntry> };
      if (v && v.version === 1 && v.projects && typeof v.projects === 'object') {
        this.broken = false;
        return v.projects;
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

  get(repo: string): LedgerEntry | null {
    return this.load()[pathKey(repo)] ?? null;
  }

  put(repo: string, e: LedgerEntry): void {
    const all = this.load();
    if (this.broken) throw new Error('журнал ожидаемого состояния основной папки повреждён');
    all[pathKey(repo)] = e;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({ version: 1, projects: all }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
}

/** Журнал переноса — локально, атомарная запись; после сбоя ничего не возобновляется само. */
export class AcceptJournal {
  readonly file: string;
  constructor(dir: string) {
    this.file = path.join(dir, 'accept-journal.json');
    const list = this.load();
    let changed = false;
    for (const e of list) {
      if (e.state === 'writing') {
        e.state = 'partial';
        e.message = 'Приложение закрылось во время переноса: основная папка могла измениться частично. Ничего не возобновлялось; можно восстановить.';
        changed = true;
      } else if (e.state === 'prepared') {
        e.state = 'cancelled';
        e.message = 'Приложение закрылось до записи — основная папка не менялась.';
        changed = true;
      } else if (e.state === 'restoring') {
        e.state = 'restore_stopped';
        e.message = 'Приложение закрылось во время восстановления. Ничего не возобновлялось; восстановление можно продолжить.';
        changed = true;
      }
    }
    if (changed) this.save(list);
  }

  load(): AcceptEntry[] {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version: number; entries: AcceptEntry[] };
      if (v && v.version === 1 && Array.isArray(v.entries)) return v.entries;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    }
    try {
      fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
    } catch {
      // нечего откладывать
    }
    return [];
  }

  save(entries: AcceptEntry[]): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({ version: 1, entries: entries.slice(-100) }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }

  put(e: AcceptEntry): void {
    e.updatedAt = new Date().toISOString();
    const list = this.load();
    const i = list.findIndex((x) => x.id === e.id);
    if (i >= 0) list[i] = e;
    else list.push(e);
    this.save(list);
  }

  /** Последняя запись версии. */
  forVersion(versionId: string): AcceptEntry | null {
    return [...this.load()].reverse().find((e) => e.versionId === versionId) ?? null;
  }

  /** Незавершённый перенос в этом проекте (частичный или прерванное восстановление). */
  unfinished(repo: string): AcceptEntry | null {
    return [...this.load()].reverse().find((e) => samePath(e.repo, repo) && ['partial', 'restore_stopped', 'writing', 'restoring'].includes(e.state)) ?? null;
  }
}

export interface AcceptServiceOptions {
  store: ReviewStore;
  journal: AcceptJournal;
  pairs: PairStore;
  /** Git через объект задания — только чтение. */
  git: JobGitRunner;
  /** Папка данных Dashboard (hooks, временные файлы сравнения). */
  dataDir: string;
  currentProject: () => string | null;
  /** Ожидаемое состояние основной папки — для последовательных переносов (задача 11). */
  ledger: MainLedger;
  /** Только для тестов: пауза или сбой перед записью каждого файла. */
  beforeWrite?: (rel: string) => Promise<void>;
}

/**
 * Автоматический перенос (автопилот): вместо отметки «пользователь просмотрел»
 * основание — разрешение, которое проверяется перед первой записью; reason — почему нельзя.
 */
export interface AcceptOptions {
  authorize?: (identity: ProjectIdentityRecord) => string | null;
  /**
   * Основание — согласие пользователя на вопрос в чате об этой версии (задача 14.4). Заменяет
   * требование «сначала посмотреть результат»; отметка просмотра не ставится.
   */
  chatConfirmed?: string;
}

export type AcceptOutcome = { ok: true; message: string } | { ok: false; reason: string; partial: boolean; cancelled: boolean };

class Cancelled extends Error {}

export class AcceptService extends EventEmitter<{ changed: [string] }> {
  /** Версии, результат которых пользователь открыл в этом запуске приложения. */
  private readonly viewed = new Set<string>();
  private running: 'accept' | 'restore' | null = null;
  private runningVersion: string | null = null;
  private cancel = false;
  private closing = false;
  private writesStarted = false;

  constructor(private readonly opt: AcceptServiceOptions) {
    super();
  }

  isBusy(): boolean {
    return this.running !== null;
  }

  /* ---------------- состояние для карточки ---------------- */

  /** Почему эту версию нельзя принять (без проверки основной папки); null — можно. */
  eligibility(v: ReviewVersion): string | null {
    const last = this.opt.journal.forVersion(v.id);
    if (last?.state === 'done') return 'эта версия уже перенесена в основную папку';
    if (last && ['partial', 'restore_stopped', 'writing', 'restoring'].includes(last.state)) return 'перенос этой версии не завершён — сначала восстановите основную папку';
    const other = this.opt.journal.unfinished(v.repo);
    if (other && other.versionId !== v.id) return 'в проекте есть незавершённый перенос другой версии — сначала восстановите его';
    if (!v.scope) return 'границы задания неизвестны (запись до учёта состояния перед заданием)';
    if (v.stale) return 'в execution есть более новые изменения — эта версия устарела';
    if (v.state === 'changes_needed') return 'Коди нашёл замечания — нужны исправления';
    if (v.state === 'incomplete') return 'проверка не завершена';
    if (v.state !== 'no_issues') return 'версия не проверена';
    if (this.opt.ledger.broken) return 'журнал перенесённых изменений повреждён — ожидаемое состояние основной папки неизвестно';
    // Прежнее изменение допустимо, только если оно уже перенесено и основная папка ожидаемо содержит ровно его.
    const led = this.opt.ledger.get(v.repo);
    const deps = v.scope.task.filter((t) => t.prior && !(led && t.path in led.files && led.files[t.path] === t.before)).map((t) => t.path);
    if (deps.length) {
      return `задание меняет файлы, которые изменили прежние, ещё не принятые задания (${deps.slice(0, 5).join(', ')}${deps.length > 5 ? '…' : ''}): переносить их отдельно нельзя`;
    }
    if (!v.scope.task.length) return 'в этом задании нет изменений';
    return null;
  }

  view(v: ReviewVersion): AcceptView {
    const last = this.opt.journal.forVersion(v.id);
    const reason = this.eligibility(v);
    const running = this.runningVersion === v.id ? this.running : null;
    const status: AcceptView['status'] = running === 'accept' ? 'accepting' : running === 'restore' ? 'restoring'
      : last?.state === 'done' ? 'accepted'
        : last?.state === 'partial' || last?.state === 'writing' ? 'partial'
          : last?.state === 'restore_stopped' || last?.state === 'restoring' ? 'restore_stopped'
            : reason ? 'unavailable' : 'available';
    return {
      status, reason: status === 'available' ? null : reason, viewed: this.viewed.has(v.id),
      journalId: last?.id ?? null, message: last?.message ?? null, restored: last?.state === 'restored', backupsDir: this.opt.store.blobs,
      mode: last?.state === 'done' ? last.mode ?? 'manual' : null,
      files: (last?.files ?? []).map((f) => ({ path: f.path, op: f.op, backup: f.backup, done: f.done, restored: f.restored }))
    };
  }

  /**
   * «Посмотреть результат»: изменения именно этого задания «до → после», итог
   * Коди и ограничения. Открытие отмечает версию просмотренной (условие «Принять»).
   */
  async result(versionId: string): Promise<ResultView | null> {
    const v = this.opt.store.version(versionId);
    if (!v) return null;
    const rec = this.opt.pairs.get(v.repo);
    const base = this.opt.store.copy(v.repo)?.base ?? {};
    const git = await safeGitFor(this.opt.git, v.repo, this.opt.dataDir).catch(() => null);
    const files: ResultView['files'] = [];
    for (const t of v.scope?.task ?? []) {
      const item = { path: t.path, change: t.change, diff: null as string | null, skipped: null as string | null };
      try {
        const beforeSha = t.before === 'base' ? base[t.path] : t.before;
        const afterSha = t.after === 'base' ? base[t.path] : t.after;
        if (beforeSha === undefined || afterSha === undefined) item.skipped = 'исходное содержимое не сохранено';
        else if (!git) item.skipped = 'настройки Git проекта не позволяют безопасно сравнить';
        else {
          const d = await diffStates(git, this.opt.dataDir, beforeSha ? this.opt.store.blob(beforeSha) : null, afterSha ? this.opt.store.blob(afterSha) : null);
          if (d === null) item.skipped = 'двоичный файл';
          else if (d.length > 60_000) item.skipped = 'изменения слишком большие для показа';
          else item.diff = d;
        }
      } catch (err) {
        item.skipped = `не удалось показать: ${(err as Error).message}`;
      }
      files.push(item);
    }
    this.viewed.add(v.id);
    this.emit('changed', v.id);
    return {
      versionId: v.id, state: v.state, summary: v.result?.summary ?? null, findings: v.result?.findings ?? [], limitations: v.result?.limitations ?? [],
      project: { name: path.basename(v.repo), path: v.repo, branch: rec?.baseBranch ?? null, baseCommit: v.baseCommit },
      files, accept: this.view(v)
    };
  }

  /** Перенесена ли какая-либо версия этого задания (по журналу переноса). */
  acceptedForTask(taskId: string): boolean {
    return this.opt.store.load().versions.some((v) => v.taskId === taskId && this.opt.journal.forVersion(v.id)?.state === 'done');
  }

  /** Быстрая проверка до резерва: основание (просмотр или согласие в чате) и пригодность версии. */
  precheck(versionId: string, basis: 'view' | 'chat' = 'view'): string | null {
    const v = this.opt.store.version(versionId);
    if (!v) return 'Версия не найдена.';
    if (basis === 'view' && !this.viewed.has(versionId)) return 'Сначала откройте результат этой версии («Посмотреть результат»).';
    const why = this.eligibility(v);
    return why ? `Принять нельзя: ${why}.` : null;
  }

  /* ---------------- перенос ---------------- */

  /** Идентичность основной папки (для разрешения автопилота). */
  async identityOf(repo: string): Promise<ProjectIdentityRecord | { error: string }> {
    return this.repoIdentity(repo);
  }

  async accept(versionId: string, options: AcceptOptions = {}): Promise<AcceptOutcome> {
    if (this.running) return { ok: false, reason: 'уже идёт перенос или восстановление', partial: false, cancelled: false };
    const v = this.opt.store.version(versionId);
    if (!v) return { ok: false, reason: 'версия не найдена', partial: false, cancelled: false };
    this.running = 'accept';
    this.runningVersion = v.id;
    this.cancel = false;
    this.writesStarted = false;
    this.emit('changed', v.id);
    let entry: AcceptEntry | null = null;
    try {
      // Ручной перенос — после просмотра результата; автоматический — по разрешению автопилота (отметка просмотра не подделывается).
      // Основание: автопилот, согласие в чате именно на эту версию или просмотр результата.
      if (options.chatConfirmed !== undefined && options.chatConfirmed !== v.id) return this.refuse('согласие относится к другой версии');
      if (!options.authorize && options.chatConfirmed === undefined && !this.viewed.has(v.id)) return this.refuse('сначала откройте результат этой версии');
      const why = this.eligibility(v);
      if (why) return this.refuse(why);
      const current = this.opt.currentProject();
      if (!current || !samePath(current, v.repo)) return this.refuse('выбран другой проект — версия относится к другому проекту');
      const rec = this.opt.pairs.get(v.repo);
      if (!rec || rec.baseCommit !== v.baseCommit) return this.refuse('рабочие копии проекта пересозданы — версия к ним не относится');
      // Перенос из сохранённого снимка, а не из execution: execution не должен уйти от проверенной версии.
      const main = await this.verifyMain(v, rec.baseBranch, [rec.copies.execution.path, rec.copies.review.path]);
      if ('error' in main) return this.refuse(main.error);
      if (options.authorize) {
        const no = options.authorize(main.identity);
        if (no) return this.refuse(no);
      }
      this.check();
      const base = this.opt.store.copy(v.repo)?.base ?? {};
      const led = main.ledger;
      const files: AcceptFile[] = [];
      for (const t of v.scope!.task) {
        const bad = checkRelPath(t.path);
        if (bad) return this.refuse(`${t.path}: ${bad}`);
        const w = walk(v.repo, t.path, false);
        if ('error' in w) return this.refuse(w.error);
        const snapFile = v.files.find((f) => f.path === t.path);
        if (!snapFile) return this.refuse(`${t.path} не входит в проверенный снимок`);
        // «До задания» должно совпадать с основной папкой: исходный коммит или то, что уже перенёс Dashboard (журнал).
        const now = readContent(v.repo, t.path);
        if ('error' in now) return this.refuse(now.error);
        const inLedger = !!led && t.path in led.files;
        let expected: string | null;
        if (t.prior) {
          if (!inLedger || led!.files[t.path] !== t.before) return this.refuse(`${t.path} изменён прежним, ещё не принятым заданием — переносить отдельно нельзя`);
          if (now.sha !== t.before) return this.refuse(`${t.path} в основной папке не совпадает с перенесённым ранее — конфликт не решается молча`);
          expected = now.sha;
        } else if (inLedger) {
          return this.refuse(`${t.path} изменён прежним принятым заданием, а задание исходит из исходного состояния — конфликт не решается молча`);
        } else if (t.change === 'added') {
          if (now.data) return this.refuse(`${t.path} уже существует в основной папке — Dashboard не перезаписывает его`);
          expected = null;
        } else {
          const b = base[t.path];
          if (b === undefined || b === null) return this.refuse(`исходное содержимое ${t.path} не сохранено — применимость не проверить`);
          if (!now.data || !sameAsBase(now.data, this.opt.store.blob(b))) {
            return this.refuse(`${t.path} в основной папке не совпадает с состоянием до задания — конфликт не решается молча`);
          }
          expected = now.sha; // фактические байты основной папки — для резервной копии и сверок
        }
        // «После»: проверенный снимок; 'base' — возврат к исходному содержимому (сохранено до первой записи в review).
        let after: string | null;
        if (t.change === 'deleted') after = null;
        else if (t.after === 'base') {
          const b = base[t.path];
          if (b === undefined) return this.refuse(`исходное содержимое ${t.path} не сохранено — вернуть его нельзя`);
          after = b;
        } else {
          after = t.after;
          if (after !== null && (typeof after !== 'string' || after !== snapFile.sha256)) return this.refuse(`${t.path}: содержимое не совпадает с проверенным снимком`);
        }
        if (after) this.opt.store.blob(after); // контрольная сумма сохранённого содержимого
        files.push({ path: t.path, op: t.change === 'added' ? 'add' : t.change === 'deleted' ? 'delete' : 'modify', before: expected, after, backup: null, done: false, restored: false });
      }
      // Резервные копии и журнал — до первой записи.
      for (const f of files) {
        if (f.before === null) continue;
        const c = readContent(v.repo, f.path);
        if ('error' in c || !c.data || c.sha !== f.before) return this.refuse(`${f.path} изменился во время подготовки`);
        f.backup = this.opt.store.putBlob(c.data);
      }
      entry = {
        id: `acc-${randomUUID()}`, versionId: v.id, repo: v.repo, createdAt: new Date().toISOString(), updatedAt: '', state: 'prepared',
        message: null, head: main.head, branch: main.branch, files, createdDirs: [], identity: main.identity, mode: options.authorize ? 'auto' : options.chatConfirmed !== undefined ? 'chat' : 'manual'
      };
      this.opt.journal.put(entry);
      this.check();
      // Автопилот мог быть выключен за время подготовки — до первой записи перенос не начинается.
      if (options.authorize) {
        const no = options.authorize(main.identity);
        if (no) throw new Error(no);
      }
      entry.state = 'writing';
      this.opt.journal.put(entry);
      this.writesStarted = true;
      for (const f of files) {
        this.check();
        if (this.opt.beforeWrite) await this.opt.beforeWrite(f.path);
        this.check();
        const now = readContent(v.repo, f.path);
        if ('error' in now || now.sha !== f.before) throw new Error(`${f.path} изменился во время переноса — остановлено`);
        if (f.after === null) {
          fs.unlinkSync(path.join(v.repo, ...f.path.split('/')));
        } else {
          const dirs = this.ensureDirs(v.repo, f.path);
          entry.createdDirs.push(...dirs);
          if (dirs.length) this.opt.journal.put(entry);
          const w = walk(v.repo, f.path, false);
          if ('error' in w) throw new Error(w.error);
          const tmp = path.join(path.dirname(w.abs), `${TMP_PREFIX}${randomBytes(6).toString('hex')}`);
          f.tmp = tmp;
          this.opt.journal.put(entry); // точный путь временного файла — до его создания
          fs.writeFileSync(tmp, this.opt.store.blob(f.after), { flag: 'wx' });
          fs.renameSync(tmp, w.abs);
          f.tmp = null;
        }
        f.done = true;
        this.opt.journal.put(entry);
      }
      // Сверка: файлы, HEAD, ветка и индекс.
      for (const f of files) {
        const c = readContent(v.repo, f.path);
        if ('error' in c || c.sha !== f.after) throw new Error(`${f.path} не совпал с проверенным снимком после записи`);
      }
      const after = await this.headState(v.repo);
      if (!after || after.head !== main.head || after.branch !== main.branch) throw new Error('HEAD или ветка основной папки изменились');
      if (!after.indexClean) throw new Error('индекс основной папки изменился');
      // Ожидаемое состояние основной папки: прежнее плюс перенесённое этим заданием.
      const nextFiles: Record<string, string | null> = { ...(led?.files ?? {}) };
      for (const t of v.scope!.task) {
        const f = files.find((x) => x.path === t.path)!;
        if (t.after === 'base') delete nextFiles[t.path];
        else nextFiles[t.path] = f.after;
      }
      this.opt.ledger.put(v.repo, { identity: main.identity, head: main.head, branch: main.branch, files: nextFiles, updatedAt: new Date().toISOString() });
      entry.state = 'done';
      entry.message = 'Перенесено в основную папку · изменения не закоммичены.';
      this.opt.journal.put(entry);
      return { ok: true, message: entry.message };
    } catch (err) {
      const stopped = err instanceof Cancelled;
      if (!entry || !this.writesStarted || !entry.files.some((f) => f.done)) {
        if (entry) {
          entry.state = 'cancelled';
          entry.message = stopped ? 'Перенос отменён до записи — основная папка не менялась.' : `Перенос не выполнен: ${(err as Error).message}. Основная папка не менялась.`;
          this.opt.journal.put(entry);
        }
        return { ok: false, reason: stopped ? 'перенос отменён' : (err as Error).message, partial: false, cancelled: stopped };
      }
      entry.state = 'partial';
      entry.message = `Перенос не завершён: ${stopped ? 'остановлен' : (err as Error).message}. Основная папка изменена частично; резервные копии сохранены — можно восстановить.`;
      this.opt.journal.put(entry);
      return { ok: false, reason: stopped ? 'перенос остановлен после начала записи' : (err as Error).message, partial: true, cancelled: false };
    } finally {
      this.running = null;
      this.runningVersion = null;
      this.emit('changed', v.id);
    }
  }

  /**
   * Восстановление после частичного переноса: перед каждым действием файл сверяется
   * с ожидаемым содержимым. Ручное изменение — остановка с объяснением, файл не трогается.
   */
  async restore(versionId: string): Promise<AcceptOutcome> {
    if (this.running) return { ok: false, reason: 'уже идёт перенос или восстановление', partial: false, cancelled: false };
    const entry = this.opt.journal.forVersion(versionId);
    if (!entry || !['partial', 'restore_stopped'].includes(entry.state)) return { ok: false, reason: 'нечего восстанавливать', partial: false, cancelled: false };
    this.running = 'restore';
    this.runningVersion = versionId;
    this.cancel = false;
    this.emit('changed', versionId);
    try {
      // Принадлежность проекта доказывается до любых файловых действий (и при каждом продолжении).
      const own = await this.verifyRestoreTarget(entry);
      if (own) throw new Error(own);
      entry.state = 'restoring';
      this.opt.journal.put(entry);
      for (const f of [...entry.files].reverse()) {
        if (this.cancel || this.closing) throw new Cancelled('остановлено');
        if (f.restored) continue;
        const bad = checkRelPath(f.path);
        if (bad) throw new Error(`${f.path}: ${bad}`);
        // Корень не подменён между файлами.
        const rootNow = this.realRoot(entry.repo);
        if (!rootNow || !entry.identity || !samePath(rootNow, entry.identity.root)) throw new Error('корень основной папки подменён во время восстановления');
        const now = readContent(entry.repo, f.path);
        if ('error' in now) throw new Error(now.error);
        if (now.sha === f.before) {
          f.restored = true; // запись не дошла или уже возвращено
        } else if (now.sha === f.after) {
          if (f.backup === null) {
            fs.unlinkSync(path.join(entry.repo, ...f.path.split('/')));
          } else {
            const w = walk(entry.repo, f.path, true);
            if ('error' in w) throw new Error(w.error);
            const tmp = path.join(path.dirname(w.abs), `${TMP_PREFIX}${randomBytes(6).toString('hex')}`);
            f.tmp = tmp;
            this.opt.journal.put(entry);
            fs.writeFileSync(tmp, this.opt.store.blob(f.backup), { flag: 'wx' });
            fs.renameSync(tmp, w.abs);
            f.tmp = null;
          }
          const c = readContent(entry.repo, f.path);
          if ('error' in c || c.sha !== f.before) throw new Error(`${f.path} не совпал с резервной копией после восстановления`);
          f.restored = true;
        } else {
          throw new Error(`${f.path} изменён после переноса (не совпадает ни с перенесённым, ни с прежним содержимым) — Dashboard его не трогает`);
        }
        this.opt.journal.put(entry);
      }
      // Временные файлы — только по точным путям, записанным для этого переноса, и только внутри проверенного корня.
      for (const f of entry.files) {
        const t = f.tmp;
        if (!t) continue;
        if (!inside(t, entry.repo) || path.basename(t).length !== TMP_PREFIX.length + 12) throw new Error('записанный путь временного файла вне основной папки');
        let st: fs.Stats | null = null;
        try {
          st = fs.lstatSync(t);
        } catch {
          st = null;
        }
        if (st && st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(t);
        f.tmp = null;
        this.opt.journal.put(entry);
      }
      // Пустые папки, созданные переносом, — только внутри проверенного корня и не ссылки.
      for (const d of [...entry.createdDirs].reverse()) {
        if (!inside(d, entry.repo) || samePath(d, entry.repo)) continue;
        try {
          const st = fs.lstatSync(d);
          if (st.isDirectory() && !st.isSymbolicLink()) fs.rmdirSync(d);
        } catch {
          // не пуста или уже нет — не трогаем
        }
      }
      entry.state = 'restored';
      entry.message = 'Восстановлено · основная папка возвращена к состоянию до переноса.';
      this.opt.journal.put(entry);
      return { ok: true, message: entry.message };
    } catch (err) {
      entry.state = 'restore_stopped';
      entry.message = `Восстановление остановлено: ${(err as Error).message}.`;
      this.opt.journal.put(entry);
      return { ok: false, reason: (err as Error).message, partial: true, cancelled: err instanceof Cancelled };
    } finally {
      this.running = null;
      this.runningVersion = null;
      this.emit('changed', versionId);
    }
  }

  /** «Стоп»: до первой записи — отмена; после — частичное состояние в безопасной точке. */
  async stop(): Promise<boolean> {
    if (!this.running) return true;
    this.cancel = true;
    while (this.running) await new Promise((r) => setTimeout(r, 20));
    return true;
  }

  /** Закрытие: дождаться безопасной точки (журнал записан). */
  async shutdown(): Promise<boolean> {
    this.closing = true;
    return this.stop();
  }

  /* ---------------- проверки ---------------- */

  private refuse(reason: string): AcceptOutcome {
    return { ok: false, reason, partial: false, cancelled: false };
  }

  private check(): void {
    if (this.cancel || this.closing) throw new Cancelled('остановлено');
  }

  /** Основная папка: тот же репозиторий, ожидаемая ветка и HEAD, без операций Git, чистая рабочая папка и индекс. */
  /** Реальный путь корня; null — недоступен. */
  private realRoot(repo: string): string | null {
    try {
      return fs.realpathSync.native(repo);
    } catch {
      return null;
    }
  }

  /** Идентичность репозитория основной папки: реальный корень, общая папка Git, корневые коммиты. */
  private async repoIdentity(repo: string): Promise<ProjectIdentityRecord | { error: string }> {
    const real = this.realRoot(repo);
    if (!real) return { error: 'основная папка недоступна' };
    if (!samePath(real, repo)) return { error: 'основная папка подменена ссылкой или junction' };
    const run = this.opt.git.runner();
    const own = await run(['-C', repo, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    if (own.code !== 0) return { error: 'не удалось проверить репозиторий основной папки' };
    const [top, gitDir, common] = own.stdout.trim().split(/\r?\n/).map((l) => l.trim());
    if (!top || !gitDir || !common || !samePath(top, repo) || !samePath(gitDir, common)) return { error: 'основная папка — не тот репозиторий (или дополнительная рабочая копия)' };
    let commonReal: string;
    try {
      commonReal = fs.realpathSync.native(common);
    } catch {
      return { error: 'папка Git основной папки недоступна' };
    }
    if (!inside(commonReal, real)) return { error: 'папка Git основной папки вынесена за её пределы' };
    const roots = await run(['-C', repo, 'rev-list', '--max-parents=0', 'HEAD']);
    if (roots.code !== 0) return { error: 'не удалось прочитать историю основной папки' };
    return { root: real, common: commonReal, roots: roots.stdout.trim().split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort().join(',') };
  }

  /**
   * Перед восстановлением (и при каждом продолжении): выбран тот же проект; реальный корень,
   * общая папка Git и корневые коммиты совпадают с записанными до переноса; HEAD и ветка —
   * как при переносе; без пересечения с копиями и данными Dashboard. Грязное состояние от
   * самого частичного переноса допустимо. null — принадлежность доказана.
   */
  private async verifyRestoreTarget(entry: AcceptEntry): Promise<string | null> {
    if (!entry.identity) return 'в записи переноса нет сведений об идентичности проекта (запись до проверки идентичности) — автоматически не восстанавливается';
    const current = this.opt.currentProject();
    if (!current || !samePath(current, entry.repo)) return 'выбран другой проект — восстановление относится к другой основной папке';
    const rec = this.opt.pairs.get(entry.repo);
    for (const d of [...(rec ? [rec.copies.execution.path, rec.copies.review.path] : []), this.opt.dataDir]) {
      if (inside(entry.repo, d) || inside(d, entry.repo)) return 'основная папка пересекается с рабочими копиями или данными Dashboard';
    }
    const id = await this.repoIdentity(entry.repo);
    if ('error' in id) return `принадлежность основной папки не доказана: ${id.error}`;
    if (!samePath(id.root, entry.identity.root) || !samePath(id.common, entry.identity.common)) return 'на месте основной папки другая папка или другой репозиторий';
    if (id.roots !== entry.identity.roots) return 'на месте основной папки другой репозиторий (другая история)';
    const run = this.opt.git.runner();
    const head = await run(['-C', entry.repo, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const b = await run(['-C', entry.repo, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (head.code !== 0 || firstLine(head.stdout) !== entry.head) return 'HEAD основной папки изменился после переноса';
    if (b.code !== 0 || firstLine(b.stdout) !== entry.branch) return 'ветка основной папки изменилась после переноса';
    return null;
  }

  private async verifyMain(v: ReviewVersion, branch: string, copies: string[]): Promise<{ head: string; branch: string; identity: ProjectIdentityRecord; ledger: LedgerEntry | null } | { error: string }> {
    const repo = v.repo;
    let real: string;
    try {
      real = fs.realpathSync.native(repo);
    } catch {
      return { error: 'основная папка недоступна' };
    }
    if (!samePath(real, repo)) return { error: 'основная папка подменена ссылкой или junction' };
    // Пересечение папок: основная папка не внутри копий и данных Dashboard, и наоборот.
    for (const d of [...copies, this.opt.dataDir]) {
      if (inside(repo, d) || inside(d, repo)) return { error: 'основная папка пересекается с рабочими копиями или данными Dashboard' };
    }
    const run = this.opt.git.runner();
    const own = await run(['-C', repo, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    if (own.code !== 0) return { error: 'не удалось проверить репозиторий основной папки' };
    const [top, gitDir, common] = own.stdout.trim().split(/\r?\n/).map((l) => l.trim());
    if (!top || !gitDir || !common || !samePath(top, repo) || !samePath(gitDir, common)) return { error: 'основная папка — не тот репозиторий (или дополнительная рабочая копия)' };
    const ops = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'].filter((f) => fs.existsSync(path.join(gitDir, f)));
    if (ops.length) return { error: `в основной папке не завершена операция Git (${ops.join(', ')})` };
    const st = await this.headState(repo);
    if (!st) return { error: 'состояние основной папки определено не полностью (Git или фильтры проекта)' };
    if (st.branch !== branch) return { error: `в основной папке другая ветка (${st.branch ?? 'отсоединённый HEAD'}), ожидалась ${branch}` };
    if (st.head !== v.baseCommit) return { error: 'HEAD основной папки отличается от исходного коммита версии — для следующего переноса нужны новые рабочие копии' };
    if (!st.indexClean) return { error: 'в индексе основной папки есть изменения (staging)' };
    const identity = await this.repoIdentity(repo);
    if ('error' in identity) return identity;
    // Допустимы только изменения, записанные самим Dashboard и полностью совпадающие с журналом.
    if (this.opt.ledger.broken) return { error: 'журнал перенесённых изменений повреждён — ожидаемое состояние основной папки неизвестно' };
    const led = this.opt.ledger.get(repo);
    if (led) {
      if (!samePath(led.identity.root, identity.root) || !samePath(led.identity.common, identity.common) || led.identity.roots !== identity.roots) {
        return { error: 'на месте основной папки другой репозиторий — журнал перенесённых изменений к нему не относится' };
      }
      if (led.head !== st.head || led.branch !== st.branch) return { error: 'HEAD или ветка основной папки изменились после прошлых переносов' };
    }
    const expected = led?.files ?? {};
    const stray = st.paths.filter((p) => !(p in expected));
    if (stray.length) {
      return { error: `в основной папке есть изменения не от Dashboard (${stray.slice(0, 5).join(', ')}${stray.length > 5 ? '…' : ''}) — сохраните или уберите их и повторите` };
    }
    for (const [p, sha] of Object.entries(expected)) {
      const c = readContent(repo, p);
      if ('error' in c) return { error: c.error };
      if (c.sha !== sha) return { error: `${p}, перенесённый ранее, изменён вне Dashboard — конфликт не решается молча` };
    }
    return { head: st.head, branch: st.branch, identity, ledger: led };
  }

  /** HEAD, ветка, чистота индекса и рабочей папки — Git только читает, без фильтров и хуков. */
  private async headState(repo: string): Promise<{ head: string; branch: string | null; indexClean: boolean; changes: number; paths: string[] } | null> {
    const git = await safeGitFor(this.opt.git, repo, this.opt.dataDir);
    if (!git) return null;
    const head = await git.run([...git.g, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const b = await git.run([...git.g, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    const cached = await git.run([...git.g, 'diff', '--cached', '--quiet', '--no-ext-diff', '--no-textconv']);
    const st = await git.run([...git.g, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
    if (head.code !== 0 || st.code !== 0 || (cached.code !== 0 && cached.code !== 1)) return null;
    return {
      head: firstLine(head.stdout), branch: b.code === 0 ? firstLine(b.stdout) : null, indexClean: cached.code === 0,
      changes: st.stdout.split('\0').filter((e) => e.length > 3).length,
      paths: st.stdout.split('\0').filter((e) => e.length > 3).map((e) => e.slice(3))
    };
  }

  /** Недостающие папки пути — по одной, без ссылок; возвращает созданные. */
  private ensureDirs(root: string, rel: string): string[] {
    const created: string[] = [];
    const parts = rel.split('/');
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      cur = path.join(cur, parts[i]!);
      let st: fs.Stats | null = null;
      try {
        st = fs.lstatSync(cur);
      } catch {
        st = null;
      }
      if (!st) {
        fs.mkdirSync(cur);
        created.push(cur);
      } else if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`в пути ${rel} есть ссылка, junction или файл вместо папки`);
      }
    }
    return created;
  }
}
