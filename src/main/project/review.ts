import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { LEGACY_ROLES, rolesOf, type AcceptView, type AgentEvent, type AgentId, type ReviewFileView, type ReviewState, type ReviewView, type Roles } from '../../shared/types.js';
import type { ClaudeAgent } from '../agents/claude/claudeAgent.js';
import type { CodexAgent } from '../agents/codex/codexAgent.js';
import { PROTECTED_DIRS, PROTECTED_FILES } from '../agents/claude/execPolicy.js';
import { buildReviewPrompt, validateReview, type ReviewPromptFile, type ReviewResult } from '../agents/codex/reviewPolicy.js';
import { findLink } from './execution.js';
import { filterDrivers, type GitRunner } from './git.js';
import type { JobGitRunner } from './gitJob.js';
import { inspectPair, pathKey, type PairStore } from './worktrees.js';

// Проверка результата Клода агентом Коди (задача 9).
//
// 1. Снимок: после успешного задания — неизменяемая версия накопительных изменений
//    execution относительно исходного коммита (изменённые и новые файлы — байты и
//    sha256 в хранилище по содержимому, удаления — списком). Ничего не коммитится.
// 2. Подготовка review: снимок переносится только в копию review этой пары после
//    проверки принадлежности, ветки, исходного коммита, ссылок и посторонних
//    изменений. Исходное содержимое каждого затрагиваемого файла review сохраняется
//    до первой записи — по нему возвращается прежняя версия. Без reset/clean/force,
//    хуков, фильтров и внешних программ сравнения. Запись журналируется; после сбоя
//    частичная запись распознаётся и не выдаётся за готовую версию.
// 3. Сверка: содержимое review совпадает со снимком, а Git видит изменёнными ровно
//    файлы снимка.
// 4. Проверка: отдельная текстовая сессия Коди (без инструментов); изменения
//    передаются данными, ответ — по схеме и проверяется приложением.
// Задача 13: проверяющий — параметр задания (Коди или Клод); роли записываются в
// версию. Версии без ролей — прежней схемы: выполнял Клод, проверял Коди.

/** Пределы одной версии. */
export const SNAPSHOT_LIMITS = { files: 300, fileBytes: 2_000_000, totalBytes: 10_000_000 };
const DIFF_LIMIT = 60_000;
const TMP_PREFIX = '.dashboard-review-tmp-';
const TMP_NAME = /^\.dashboard-review-tmp-[0-9a-f]{12}$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export interface SnapshotFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  /** sha256 содержимого; null — файл удалён. */
  sha256: string | null;
  size: number;
}

/** Изменение именно этого задания: сравнение «до задания → после». 'base' — содержимое исходного коммита. */
export interface TaskChange {
  path: string;
  change: 'added' | 'modified' | 'deleted';
  before: string | null | 'base';
  after: string | null | 'base';
  /** Путь был изменён ещё до задания (относительно исходного коммита). */
  prior: boolean;
}

/** Состояние execution до задания: все изменения относительно исходного коммита с содержимым (sha256). */
export interface Baseline {
  id: string;
  repo: string;
  taskId: string;
  createdAt: string;
  baseCommit: string;
  fingerprint: string;
  files: SnapshotFile[];
}

export interface ReviewVersion {
  id: string;
  repo: string;
  conversationId: string;
  taskId: string;
  createdAt: string;
  baseCommit: string;
  /** Отпечаток содержимого версии: исходный коммит и пары путь–sha256. */
  fingerprint: string;
  files: SnapshotFile[];
  totalBytes: number;
  task: string;
  report: string;
  state: ReviewState;
  message: string | null;
  result: ReviewResult | null;
  omitted: string[];
  attempts: number;
  checkedAt: string | null;
  /** В execution появились более новые изменения: результат относится только к этой версии. */
  stale: boolean;
  /**
   * Границы задания (задача 9.1): состояние до него и изменения именно этого задания.
   * Нет (записи до 9.1) — границы неизвестны, такую версию нельзя считать проверенной по заданию.
   */
  scope?: { baselineId: string; baselineFingerprint: string; before: SnapshotFile[]; task: TaskChange[] } | null;
  /** Требования для проверки: задание, уточнения и связь с исправляемой версией. */
  requirements?: string;
  fixOf?: { versionId: string; findings: string } | null;
  /** Ключ повторного использования: содержимое после, состояние до и требования. */
  key?: string;
  /** Исполнитель и проверяющий (задача 13); нет — прежняя схема. */
  roles?: Roles;
}

/** Что Dashboard записал в копию review (на пару проекта). */
interface CopyState {
  reviewPath: string;
  /** Исходное содержимое затронутых путей: sha256 или null — файла не было. */
  base: Record<string, string | null>;
  /** Последняя полностью перенесённая и сверенная версия. */
  applied: { versionId: string; files: Record<string, string | null> } | null;
  /** Перенос начат и не завершён (после сбоя — частичная запись). */
  applying: { from: Record<string, string | null> | null; to: Record<string, string | null>; versionId: string; paths: string[] } | null;
}

interface Journal {
  version: 1;
  versions: ReviewVersion[];
  copies: Record<string, CopyState>;
  /** Состояния execution до заданий (задача 9.1). В старых журналах нет. */
  baselines?: Baseline[];
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const firstLine = (s: string) => s.trim().split(/\r?\n/)[0]?.trim() ?? '';
const samePath = (a: string, b: string) => pathKey(a) === pathKey(b);

/** Журнал версий и хранилище содержимого — локально, в папке данных приложения. */
export class ReviewStore {
  readonly file: string;
  readonly blobs: string;

  constructor(dir: string) {
    this.file = path.join(dir, 'review-journal.json');
    this.blobs = path.join(dir, 'review-blobs');
    // После перезапуска ничего не продолжается и не отправляется само.
    const j = this.load();
    let changed = false;
    for (const v of j.versions) {
      if (v.state === 'preparing' || v.state === 'reviewing') {
        v.state = 'interrupted';
        v.message = 'Приложение закрылось во время подготовки или проверки. Ничего не отправлялось автоматически; проверку можно повторить.';
        changed = true;
      }
    }
    if (changed) this.save(j);
  }

  load(): Journal {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Journal;
      if (v && v.version === 1 && Array.isArray(v.versions) && v.copies && typeof v.copies === 'object') return v;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, versions: [], copies: {} };
    }
    try {
      fs.renameSync(this.file, `${this.file}.corrupt-${Date.now()}`);
    } catch {
      // нечего откладывать
    }
    return { version: 1, versions: [], copies: {} };
  }

  save(j: Journal): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({ ...j, versions: j.versions.slice(-50), baselines: (j.baselines ?? []).slice(-50) }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }

  version(id: string): ReviewVersion | null {
    return this.load().versions.find((v) => v.id === id) ?? null;
  }

  latest(repo: string): ReviewVersion | null {
    return [...this.load().versions].reverse().find((v) => samePath(v.repo, repo)) ?? null;
  }

  putVersion(v: ReviewVersion): void {
    const j = this.load();
    const i = j.versions.findIndex((x) => x.id === v.id);
    if (i >= 0) j.versions[i] = v;
    else j.versions.push(v);
    this.save(j);
  }

  /** Более старые версии проекта — устаревшие. Возвращает изменённые. */
  markOlderStale(repo: string, keep: string): ReviewVersion[] {
    const j = this.load();
    const out: ReviewVersion[] = [];
    for (const v of j.versions) {
      if (samePath(v.repo, repo) && v.id !== keep && !v.stale) {
        v.stale = true;
        out.push(v);
      }
    }
    if (out.length) this.save(j);
    return out;
  }

  baseline(id: string): Baseline | null {
    return (this.load().baselines ?? []).find((b) => b.id === id) ?? null;
  }

  putBaseline(b: Baseline): void {
    const j = this.load();
    j.baselines = [...(j.baselines ?? []), b];
    this.save(j);
  }

  copy(repo: string): CopyState | null {
    return this.load().copies[pathKey(repo)] ?? null;
  }

  putCopy(repo: string, c: CopyState): void {
    const j = this.load();
    j.copies[pathKey(repo)] = c;
    this.save(j);
  }

  /** Неизменяемое содержимое: имя — sha256, запись — через временный файл. */
  putBlob(data: Buffer): string {
    const h = sha(data);
    const p = path.join(this.blobs, h);
    if (!fs.existsSync(p)) {
      fs.mkdirSync(this.blobs, { recursive: true });
      const tmp = `${p}.tmp-${randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, data, { flag: 'wx' });
      fs.renameSync(tmp, p);
    }
    return h;
  }

  /** Содержимое по sha256 с повторной проверкой суммы. */
  blob(h: string): Buffer {
    if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('неверная контрольная сумма');
    const b = fs.readFileSync(path.join(this.blobs, h));
    if (sha(b) !== h) throw new Error(`содержимое ${h.slice(0, 12)} в хранилище повреждено`);
    return b;
  }
}

/** Путь Git (относительный, через «/») безопасен для переноса. null — да, иначе причина. */
export function checkRelPath(rel: string): string | null {
  if (!rel || rel.length > 400) return 'пустой или слишком длинный путь';
  if (rel.includes('\\')) return 'обратная косая черта в пути';
  if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) return 'абсолютный путь';
  if (/[\u0000-\u001f<>:"|?*]/.test(rel)) return 'недопустимые символы в пути';
  const parts = rel.split('/');
  for (const s of parts) {
    if (!s || s === '.' || s === '..') return 'переход «..» или пустая часть пути';
    if (/[. ]$/.test(s)) return 'часть пути оканчивается точкой или пробелом';
    if (RESERVED.test(s)) return 'зарезервированное имя Windows';
    const low = s.toLowerCase();
    if (PROTECTED_DIRS.includes(low) || /^git~\d+$/.test(low)) return 'служебная папка Git или Claude';
  }
  if (PROTECTED_FILES.map((f) => f.toLowerCase()).includes(parts[parts.length - 1]!.toLowerCase())) return 'защищённый файл инструкций или настроек';
  return null;
}

/**
 * Обход пути внутри корня без ссылок: каждая часть — обычная папка, цель —
 * обычный файл или её нет. create — создать недостающие папки по одной.
 */
export function walk(root: string, rel: string, create: boolean): { abs: string; exists: boolean } | { error: string } {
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
      if (!create) return { abs: path.join(root, ...parts), exists: false };
      fs.mkdirSync(cur);
      continue;
    }
    if (st.isSymbolicLink()) return { error: `в пути ${rel} есть ссылка или junction` };
    if (!st.isDirectory()) return { error: `в пути ${rel} файл вместо папки` };
  }
  const abs = path.join(root, ...parts);
  let st: fs.Stats | null = null;
  try {
    st = fs.lstatSync(abs);
  } catch {
    st = null;
  }
  if (!st) return { abs, exists: false };
  if (st.isSymbolicLink()) return { error: `${rel} — ссылка или junction` };
  if (!st.isFile()) return { error: `${rel} — не обычный файл` };
  // Реальный путь — внутри корня (на случай подмены, которую не видно по частям).
  const real = fs.realpathSync.native(abs);
  const rootReal = fs.realpathSync.native(root);
  if (!pathKey(real).startsWith(pathKey(rootReal) + '\\')) return { error: `${rel} выходит за пределы копии` };
  return { abs, exists: true };
}

export function readContent(root: string, rel: string): { sha: string | null; data: Buffer | null } | { error: string } {
  const w = walk(root, rel, false);
  if ('error' in w) return w;
  if (!w.exists) return { sha: null, data: null };
  const data = fs.readFileSync(w.abs);
  return { sha: sha(data), data };
}

interface StatusEntry {
  xy: string;
  path: string;
}

export interface ReviewServiceOptions {
  store: ReviewStore;
  pairs: PairStore;
  /** Git через объект задания — только чтение копий. */
  git: JobGitRunner;
  /** Папка данных Dashboard (для пустого каталога hooks). */
  dataDir: string;
  /** Проверяющий Коди (прежняя схема). */
  reviewer: Reviewer;
  /** Проверяющие по агентам (задача 13); без записи — только Коди. */
  reviewers?: Partial<Record<AgentId, Reviewer>>;
  /** Только для тестов: пауза перед записью каждого пути в review (проверка «Стопа» и частичной записи). */
  beforeWrite?: (rel: string) => Promise<void>;
  /** Состояние приёмки версии для карточки (задача 10). */
  acceptView?: (v: ReviewVersion) => AcceptView;
}

const NO_ACCEPT: AcceptView = { status: 'unavailable', reason: 'приёмка недоступна', viewed: false, journalId: null, message: null, restored: false, backupsDir: '', files: [], mode: null };

export interface ReviewInput {
  repo: string;
  conversationId: string;
  taskId: string;
  task: string;
  report: string;
  /** Состояние execution до задания (captureBefore); null — неизвестно. */
  baselineId: string | null;
  /** Требования: задание с уточнениями и, при исправлении, исходные требования и замечания. */
  requirements: string;
  fixOf: { versionId: string; findings: string } | null;
  /** Исполнитель и проверяющий задания; без них — прежняя схема. */
  roles?: Roles;
}

/**
 * Итог этапа проверки. reason — причина для «не проверены» или пояснение;
 * noTaskChanges — задание ничего не изменило (проверять нечего).
 */
export type ReviewOutcome = { state: ReviewState; reason: string | null; versionId: string | null; noTaskChanges?: boolean };

class Cancelled extends Error {}
const STOPPED = 'проверка остановлена';
const NAME: Record<AgentId, string> = { kodi: 'Коди', klod: 'Клод' };

/** Подготовка версии и проверка (Коди или Клод). Один цикл за раз; «Стоп» — на любом этапе. */
export class ReviewService extends EventEmitter<{ event: [AgentEvent] }> {
  private stage: 'snapshot' | 'prepare' | 'review' | null = null;
  private cancel = false;
  private closing = false;
  /** Проверяющий идущей проверки. */
  private current: Reviewer | null = null;

  constructor(private readonly opt: ReviewServiceOptions) {
    super();
  }

  /** Проверяющий агента; null — такой проверки нет в этой сборке. */
  reviewerOf(id: AgentId): Reviewer | null {
    return this.opt.reviewers?.[id] ?? (id === 'kodi' ? this.opt.reviewer : null);
  }

  private allReviewers(): Reviewer[] {
    return [...new Set([this.opt.reviewer, ...Object.values(this.opt.reviewers ?? {})].filter((r): r is Reviewer => !!r))];
  }

  isBusy(): boolean {
    return this.stage !== null || this.opt.git.busy || this.allReviewers().some((r) => r.agent.isBusy());
  }

  /** Полный цикл после задания: снимок → review → проверка. */
  async afterTask(input: ReviewInput): Promise<ReviewOutcome> {
    return this.cycle(input, null);
  }

  /** Явный повтор проверки сохранённой версии — без повторного выполнения. */
  async retry(input: ReviewInput, versionId: string): Promise<ReviewOutcome> {
    return this.cycle(input, versionId);
  }

  /**
   * Состояние execution до задания (задача 9.1): все изменения относительно
   * исходного коммита с содержимым — по нему после задания выделяются изменения
   * именно этого задания. Не удалось сохранить полностью — задание не запускается.
   */
  async captureBefore(repo: string, taskId: string): Promise<{ ok: true; id: string } | { ok: false; reason: string }> {
    if (this.stage) return { ok: false, reason: 'идёт подготовка или проверка версии' };
    if (this.closing) return { ok: false, reason: 'приложение закрывается' };
    this.cancel = false;
    this.stage = 'snapshot';
    try {
      const snap = await this.snapshot(repo);
      if ('error' in snap) return { ok: false, reason: this.cancel ? 'остановлено' : snap.error };
      const b: Baseline = { id: `base-${randomUUID()}`, repo, taskId, createdAt: new Date().toISOString(), baseCommit: snap.baseCommit, fingerprint: snap.fingerprint, files: snap.files };
      this.opt.store.putBaseline(b);
      return { ok: true, id: b.id };
    } catch (err) {
      return { ok: false, reason: this.cancel || err instanceof Cancelled ? 'остановлено' : (err as Error).message };
    } finally {
      this.stage = null;
    }
  }

  /** Версии разговора по порядку создания (доработка 14.4.1: «Перенеси результат»). */
  conversationVersions(conversationId: string): string[] {
    return this.opt.store.load().versions.filter((v) => v.conversationId === conversationId).map((v) => v.id);
  }

  /** Сведения о версии для сценария (повтор, исправление замечаний, итог в истории разговора). */
  versionInfo(id: string): (Pick<ReviewVersion, 'repo' | 'conversationId' | 'taskId' | 'task' | 'report' | 'stale' | 'state'> & {
    canRetry: boolean; scopeKnown: boolean; requirements: string; fixOf: ReviewVersion['fixOf']; summary: string | null; findings: ReviewResult['findings']; limitations: string[]; roles: Roles;
  }) | null {
    const v = this.opt.store.version(id);
    if (!v) return null;
    return {
      repo: v.repo, conversationId: v.conversationId, taskId: v.taskId, task: v.task, report: v.report, stale: v.stale, state: v.state,
      canRetry: this.view(v).canRetry, scopeKnown: !!v.scope, requirements: v.requirements ?? v.task, fixOf: v.fixOf ?? null,
      summary: v.result?.summary ?? null, findings: v.result?.findings ?? [], limitations: v.result?.limitations ?? [], roles: rolesOf(v.roles)
    };
  }

  /** «Стоп» текущего этапа. true — остановка подтверждена. */
  async stop(): Promise<boolean> {
    if (!this.stage) return true;
    this.cancel = true;
    if (this.stage === 'review') return this.current ? this.current.stop() : true;
    const stopped = await this.opt.git.abortAll();
    while (this.stage === 'snapshot' || this.stage === 'prepare') await new Promise((r) => setTimeout(r, 20));
    return stopped && this.opt.git.resume();
  }

  async shutdown(): Promise<boolean> {
    this.closing = true;
    const a = await this.stop();
    const b = await Promise.all(this.allReviewers().map((r) => r.agent.shutdown()));
    return a && b.every(Boolean);
  }

  view(v: ReviewVersion, reviewDir: string | null = null): ReviewView {
    const final = v.state === 'no_issues' || v.state === 'changes_needed';
    return {
      versionId: v.id, conversationId: v.conversationId, taskId: v.taskId, state: v.state, message: v.message,
      summary: v.result?.summary ?? null, findings: v.result?.findings ?? [], limitations: v.result?.limitations ?? [],
      stale: v.stale, attempts: v.attempts,
      canRetry: !v.stale && !final && !!v.scope && v.state !== 'preparing' && v.state !== 'reviewing',
      scope: v.scope
        ? {
          known: true,
          task: v.scope.task.map((t) => ({ path: t.path, change: t.change, prior: t.prior })),
          prior: v.scope.before.map((f) => ({ path: f.path, status: f.status, changedInTask: v.scope!.task.some((t) => t.path === f.path) }))
        }
        : { known: false, task: [], prior: [] },
      fixOf: v.fixOf?.versionId ?? null,
      roles: rolesOf(v.roles),
      accept: this.opt.acceptView ? this.opt.acceptView(v) : NO_ACCEPT,
      details: {
        baseCommit: v.baseCommit, fingerprint: v.fingerprint, createdAt: v.createdAt, checkedAt: v.checkedAt, omitted: v.omitted,
        reviewDir: reviewDir ?? this.opt.pairs.get(v.repo)?.copies.review.path ?? null,
        snapshotDir: this.opt.store.blobs,
        files: v.files.map((f): ReviewFileView => ({ path: f.path, status: f.status, sha256: f.sha256, size: f.size }))
      }
    };
  }

  /** Карточка версии по журналу (задача 12: восстановление истории); null — версии нет. */
  viewById(versionId: string): ReviewView | null {
    const v = this.opt.store.version(versionId);
    return v ? this.view(v) : null;
  }

  /** Обновить карточку версии (например, после изменения состояния приёмки). */
  refresh(versionId: string): void {
    const v = this.opt.store.version(versionId);
    if (v) this.emitView(v);
  }

  private emitView(v: ReviewVersion): void {
    this.emit('event', { kind: 'review', conversationId: v.conversationId, review: this.view(v) });
  }

  private set(v: ReviewVersion, state: ReviewState, message: string | null): void {
    v.state = state;
    v.message = message;
    this.opt.store.putVersion(v);
    this.emitView(v);
  }

  private check(): void {
    if (this.cancel || this.closing) throw new Cancelled('остановлено');
  }

  private async cycle(input: ReviewInput, versionId: string | null): Promise<ReviewOutcome> {
    if (this.stage) return { state: 'not_reviewed', reason: 'уже идёт подготовка или проверка версии', versionId: null };
    if (this.closing) return { state: 'not_reviewed', reason: 'приложение закрывается', versionId: null };
    this.cancel = false;
    let v: ReviewVersion | null = null;
    try {
      // 1. Версия: новый снимок или сохранённая версия (повтор).
      if (versionId) {
        v = this.opt.store.version(versionId);
        if (!v || !samePath(v.repo, input.repo)) return { state: 'not_reviewed', reason: 'эта версия не найдена в журнале', versionId };
        // Записи до 9.1 — без состояния до задания: границы неизвестны, не угадываем.
        if (!v.scope) return { state: v.state, reason: 'версия записана без состояния до задания — проверить её по границам задания нельзя', versionId };
        if (v.stale) return { state: v.state, reason: 'в execution есть более новые изменения — повторить можно только проверку последней версии', versionId };
        if (v.state === 'no_issues' || v.state === 'changes_needed') return { state: v.state, reason: 'эта версия уже проверена — повтор не нужен', versionId };
      } else {
        this.stage = 'snapshot';
        const snap = await this.snapshot(input.repo);
        if ('error' in snap) return { state: 'not_reviewed', reason: this.cancel ? STOPPED : snap.error, versionId: null };
        // Границы задания: состояние до него обязано быть сохранено и относиться к тем же копиям.
        const base = input.baselineId ? this.opt.store.baseline(input.baselineId) : null;
        if (!base || base.baseCommit !== snap.baseCommit || !samePath(base.repo, input.repo)) {
          return { state: 'not_reviewed', reason: 'состояние execution до задания неизвестно — границы задания не определить, проверка не выполнялась', versionId: null };
        }
        const task = taskChanges(base.files, snap.files);
        if (!task.length) return { state: 'not_reviewed', reason: null, versionId: null, noTaskChanges: true };
        const roles = rolesOf(input.roles);
        const key = reviewKey(snap.fingerprint, base.fingerprint, input.requirements, input.fixOf?.versionId ?? null, roles);
        // Тот же результат, то же состояние до задания, те же требования и те же роли — без дубликата.
        const prev = this.opt.store.latest(input.repo);
        const prevRoles = prev ? rolesOf(prev.roles) : null;
        if (prev && !prev.stale && prev.key === key && prevRoles!.executor === roles.executor && prevRoles!.reviewer === roles.reviewer) {
          v = prev;
          if (v.state === 'no_issues' || v.state === 'changes_needed') {
            this.emitView(v);
            return { state: v.state, reason: 'та же версия с теми же требованиями уже проверена', versionId: v.id };
          }
        } else {
          v = {
            id: `ver-${randomUUID()}`, repo: input.repo, conversationId: input.conversationId, taskId: input.taskId,
            createdAt: new Date().toISOString(), baseCommit: snap.baseCommit, fingerprint: snap.fingerprint, files: snap.files,
            totalBytes: snap.files.reduce((s, f) => s + f.size, 0), task: input.task.slice(0, 8000), report: input.report.slice(0, 8000),
            state: 'preparing', message: null, result: null, omitted: [], attempts: 0, checkedAt: null, stale: false,
            scope: { baselineId: base.id, baselineFingerprint: base.fingerprint, before: base.files, task },
            requirements: input.requirements.slice(0, 16_000), fixOf: input.fixOf, key, roles: rolesOf(input.roles)
          };
          this.opt.store.putVersion(v);
          for (const old of this.opt.store.markOlderStale(input.repo, v.id)) this.emitView(old);
        }
      }
      v.attempts++;
      v.result = null;
      v.omitted = [];
      v.conversationId = input.conversationId;
      v.taskId = input.taskId;
      const scope = v.scope!;
      // Роли — версии (повтор и та же версия проверяются тем же проверяющим).
      const roles = rolesOf(v.roles);
      const reviewer = this.reviewerOf(roles.reviewer);
      const who = NAME[roles.reviewer];
      this.set(v, 'preparing', 'Готовлю версию для проверки');
      // 2–3. Перенос в review и сверка.
      this.stage = 'prepare';
      const prep = await this.prepare(v);
      if ('error' in prep) {
        const reason = this.cancel ? STOPPED : prep.error;
        this.set(v, 'not_reviewed', `Изменения не проверены: ${reason}.`);
        return { state: 'not_reviewed', reason, versionId: v.id };
      }
      this.check();
      // 4. Проверка: изменения этого задания — данные для проверки, прежние — контекст.
      if (!reviewer) {
        const reason = `проверка агентом ${who} недоступна`;
        this.set(v, 'not_reviewed', `Изменения не проверены: ${reason}.`);
        return { state: 'not_reviewed', reason, versionId: v.id };
      }
      const files = await this.taskDiffs(v, scope.task);
      this.check();
      this.stage = 'review';
      this.current = reviewer;
      this.set(v, 'reviewing', `${who} проверяет`);
      const prompt = buildReviewPrompt({
        requirements: v.requirements ?? v.task, report: v.report, versionId: v.id, baseCommit: v.baseCommit, task: files, fix: v.fixOf ?? null,
        prior: scope.before.map((f) => ({ path: f.path, status: f.status, changedInTask: scope.task.some((t) => t.path === f.path) })),
        executor: roles.executor
      });
      const r = await reviewer.review(prompt.text);
      if (!r.ok) {
        const reason = r.stopped || this.cancel ? STOPPED : r.reason;
        this.set(v, 'not_reviewed', `Изменения не проверены: ${reason}.`);
        return { state: 'not_reviewed', reason, versionId: v.id };
      }
      const valid = validateReview(r.text, v.files.map((f) => f.path), prompt.omitted, roles.reviewer);
      if (!valid.ok) {
        const reason = `ответ ${who} не прошёл проверку (${valid.reason})`;
        this.set(v, 'not_reviewed', `Изменения не проверены: ${reason}.`);
        return { state: 'not_reviewed', reason, versionId: v.id };
      }
      v.result = valid.result;
      v.omitted = prompt.omitted;
      v.checkedAt = new Date().toISOString();
      // Устаревший результат: execution изменился после снимка.
      const now = await this.fingerprintNow(input.repo, v.baseCommit).catch(() => null);
      if (now !== v.fingerprint) v.stale = true;
      const label = valid.result.verdict === 'no_issues' ? 'замечаний нет' : valid.result.verdict === 'changes_needed' ? 'нужны исправления' : 'проверка не завершена';
      this.set(v, valid.result.verdict, `Проверка ${who}: ${label}.`);
      const reason = valid.result.verdict === 'incomplete' ? valid.result.limitations[0] ?? null : null;
      return { state: valid.result.verdict, reason, versionId: v.id };
    } catch (err) {
      const stopped = err instanceof Cancelled || this.cancel;
      const reason = stopped ? STOPPED : (err as Error).message;
      if (v) this.set(v, 'not_reviewed', `Изменения не проверены: ${reason}.`);
      return { state: 'not_reviewed', reason, versionId: v?.id ?? null };
    } finally {
      this.stage = null;
      this.current = null;
    }
  }

  /* ---------------- Git (только чтение) ---------------- */

  private async safeGit(dir: string): Promise<{ run: GitRunner; g: string[] } | null> {
    return safeGitFor(this.opt.git, dir, this.opt.dataDir);
  }

  private async status(git: { run: GitRunner; g: string[] }): Promise<StatusEntry[] | null> {
    const st = await git.run([...git.g, '--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all']);
    if (st.code !== 0) return null;
    return st.stdout.split('\0').filter((e) => e.length > 3).map((e) => ({ xy: e.slice(0, 2), path: e.slice(3) }));
  }

  /** Копия — рабочая копия пары на ожидаемой ветке, на исходном коммите, без ссылок и незавершённых операций. */
  private async verifyCopy(repo: string, dir: string, branch: string, baseCommit: string, role: 'execution' | 'review'): Promise<string | null> {
    const run = this.opt.git.runner();
    const rec = this.opt.pairs.get(repo);
    if (!rec || rec.state !== 'ready') return 'рабочие копии проекта не готовы';
    const ins = await inspectPair(rec, run);
    const c = ins.copies.find((x) => x.role === role);
    if (!c || c.state !== 'ok') return `копия ${role} не подходит: ${c?.detail ?? ins.error ?? 'нет сведений'}`;
    let real: string;
    try {
      real = fs.realpathSync.native(dir);
    } catch {
      return `папка ${role} недоступна`;
    }
    if (!samePath(real, dir)) return `папка ${role} подменена ссылкой или junction`;
    const own = await run(['-C', dir, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir']);
    const repoDirs = await run(['-C', repo, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (own.code !== 0 || repoDirs.code !== 0) return `не удалось проверить принадлежность копии ${role}`;
    const [top, gitDir, common] = own.stdout.trim().split(/\r?\n/).map((l) => l.trim());
    if (!top || !gitDir || !common || !samePath(top, dir) || !samePath(common, firstLine(repoDirs.stdout))) return `копия ${role} не принадлежит проекту`;
    const b = await run(['-C', dir, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    if (b.code !== 0 || firstLine(b.stdout) !== branch) return `в копии ${role} не ожидаемая ветка ${branch}`;
    const head = await run(['-C', dir, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (head.code !== 0 || firstLine(head.stdout) !== baseCommit) return `копия ${role} ушла с исходного коммита (в ней появились коммиты)`;
    const ops = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'].filter((f) => fs.existsSync(path.join(gitDir, f)));
    if (ops.length) return `в копии ${role} не завершена операция Git (${ops.join(', ')})`;
    const link = findLink(dir);
    if (link.tooMany) return `в копии ${role} слишком много файлов для проверки ссылок`;
    if (link.found) return `в копии ${role} есть ссылка или junction (${link.found})`;
    return null;
  }

  /* ---------------- 1. снимок ---------------- */

  private async snapshot(repo: string): Promise<{ baseCommit: string; fingerprint: string; files: SnapshotFile[] } | { error: string }> {
    const rec = this.opt.pairs.get(repo);
    if (!rec) return { error: 'рабочие копии проекта не найдены' };
    const exec = rec.copies.execution;
    const bad = await this.verifyCopy(rec.repo, exec.path, exec.branch, rec.baseCommit, 'execution');
    if (bad) return { error: bad };
    this.check();
    const git = await this.safeGit(exec.path);
    if (!git) return { error: 'не удалось безопасно прочитать настройки Git копии execution' };
    const entries = await this.status(git);
    if (!entries) return { error: 'не удалось получить список изменений execution' };
    if (entries.length > SNAPSHOT_LIMITS.files) return { error: `снимок слишком большой: ${entries.length} файлов (предел ${SNAPSHOT_LIMITS.files})` };
    const files: SnapshotFile[] = [];
    let total = 0;
    for (const e of entries) {
      this.check();
      const why = checkRelPath(e.path);
      if (why) return { error: `файл ${e.path} нельзя переносить: ${why}` };
      const c = readContent(exec.path, e.path);
      if ('error' in c) return { error: c.error };
      if (c.data === null) {
        if (e.xy === '??' || e.xy[0] === 'A') continue; // новый файл уже исчез — изменения нет
        files.push({ path: e.path, status: 'deleted', sha256: null, size: 0 });
        continue;
      }
      if (c.data.length > SNAPSHOT_LIMITS.fileBytes) return { error: `файл ${e.path} слишком большой для проверки (${c.data.length} байт)` };
      total += c.data.length;
      if (total > SNAPSHOT_LIMITS.totalBytes) return { error: `снимок слишком большой: больше ${SNAPSHOT_LIMITS.totalBytes} байт` };
      const h = this.opt.store.putBlob(c.data);
      files.push({ path: e.path, status: e.xy === '??' || e.xy[0] === 'A' ? 'added' : 'modified', sha256: h, size: c.data.length });
    }
    // Execution не менялся во время снимка.
    const again = await this.status(git);
    if (!again || again.map((x) => x.xy + x.path).join('\0') !== entries.map((x) => x.xy + x.path).join('\0')) return { error: 'execution изменился во время снимка' };
    for (const f of files) {
      const c = readContent(exec.path, f.path);
      if ('error' in c || c.sha !== f.sha256) return { error: 'execution изменился во время снимка' };
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    return { baseCommit: rec.baseCommit, fingerprint: fingerprint(rec.baseCommit, files), files };
  }

  /** Отпечаток текущих изменений execution (для устаревших результатов). */
  async fingerprintNow(repo: string, baseCommit: string): Promise<string | null> {
    const rec = this.opt.pairs.get(repo);
    if (!rec) return null;
    const git = await this.safeGit(rec.copies.execution.path);
    if (!git) return null;
    const entries = await this.status(git);
    if (!entries) return null;
    const files: SnapshotFile[] = [];
    for (const e of entries) {
      const c = readContent(rec.copies.execution.path, e.path);
      if ('error' in c) return null;
      if (c.data === null) {
        if (e.xy === '??' || e.xy[0] === 'A') continue;
        files.push({ path: e.path, status: 'deleted', sha256: null, size: 0 });
      } else files.push({ path: e.path, status: 'modified', sha256: c.sha, size: c.data.length });
    }
    files.sort((a, b) => (a.path < b.path ? -1 : 1));
    return fingerprint(baseCommit, files);
  }

  /* ---------------- 2–3. перенос в review и сверка ---------------- */

  private async prepare(v: ReviewVersion): Promise<{ ok: true } | { error: string }> {
    const rec = this.opt.pairs.get(v.repo);
    if (!rec) return { error: 'рабочие копии проекта не найдены' };
    if (rec.baseCommit !== v.baseCommit) return { error: 'рабочие копии пересозданы от другого коммита — версия к ним не относится' };
    const review = rec.copies.review;
    const bad = await this.verifyCopy(rec.repo, review.path, review.branch, rec.baseCommit, 'review');
    if (bad) return { error: bad };
    this.check();
    const git = await this.safeGit(review.path);
    if (!git) return { error: 'не удалось безопасно прочитать настройки Git копии review' };
    let cs = this.opt.store.copy(rec.repo);
    if (!cs || !samePath(cs.reviewPath, review.path)) cs = { reviewPath: review.path, base: {}, applied: null, applying: null };
    const target: Record<string, string | null> = Object.fromEntries(v.files.map((f) => [f.path, f.sha256]));

    // Посторонние изменения: всё изменённое в review должно совпадать с тем, что записал Dashboard.
    const entries = await this.status(git);
    if (!entries) return { error: 'не удалось получить состояние копии review' };
    const stray: string[] = [];
    const tmpFiles: string[] = [];
    for (const e of entries) {
      const name = e.path.split('/').pop() ?? '';
      if (e.xy === '??' && TMP_NAME.test(name) && cs.applying) {
        tmpFiles.push(e.path); // временный файл прерванной записи Dashboard
        continue;
      }
      if (checkRelPath(e.path)) {
        stray.push(e.path);
        continue;
      }
      const c = readContent(review.path, e.path);
      if ('error' in c) return { error: c.error };
      const ok = [cs.applied?.files[e.path], cs.applying?.to[e.path], cs.applying?.from?.[e.path]];
      const known = e.path in (cs.applied?.files ?? {}) || e.path in (cs.applying?.to ?? {}) || e.path in (cs.applying?.from ?? {});
      if (!known || !ok.some((x) => x !== undefined && x === c.sha)) stray.push(e.path);
    }
    if (stray.length) {
      return { error: `в копии review есть изменения, которых Dashboard не делал (${stray.slice(0, 5).join(', ')}${stray.length > 5 ? '…' : ''}). Dashboard их не трогает — разберите копию review вручную` };
    }
    this.check();

    // Пути: новая версия и всё, что Dashboard менял раньше (вернуть к исходному).
    const changedNow = entries.filter((e) => !tmpFiles.includes(e.path)).map((e) => e.path);
    const paths = [...new Set([...Object.keys(target), ...changedNow, ...Object.keys(cs.applying?.to ?? {})])].sort();
    // Исходное содержимое — до первой записи в путь.
    for (const p of paths) {
      if (p in cs.base) continue;
      if (changedNow.includes(p)) return { error: `не сохранено исходное содержимое ${p} — копия review изменена вне Dashboard` };
      const c = readContent(review.path, p);
      if ('error' in c) return { error: c.error };
      cs.base[p] = c.data ? this.opt.store.putBlob(c.data) : null;
    }
    const desired = (p: string) => (p in target ? target[p]! : cs!.base[p]!);
    cs.applying = { from: cs.applied?.files ?? null, to: target, versionId: v.id, paths };
    this.opt.store.putCopy(rec.repo, cs);
    for (const t of tmpFiles) {
      const w = walk(review.path, t, false);
      if (!('error' in w) && w.exists) fs.unlinkSync(w.abs);
    }
    for (const p of paths) {
      this.check();
      if (this.opt.beforeWrite) await this.opt.beforeWrite(p);
      this.check();
      const want = desired(p);
      const w = walk(review.path, p, want !== null);
      if ('error' in w) return { error: w.error };
      if (want === null) {
        if (w.exists) fs.unlinkSync(w.abs);
        continue;
      }
      const data = this.opt.store.blob(want);
      const tmp = path.join(path.dirname(w.abs), `${TMP_PREFIX}${randomBytes(6).toString('hex')}`);
      fs.writeFileSync(tmp, data, { flag: 'wx' });
      fs.renameSync(tmp, w.abs);
    }
    // Сверка: содержимое и список изменённых Git файлов — ровно версия.
    for (const p of paths) {
      const c = readContent(review.path, p);
      if ('error' in c || c.sha !== desired(p)) return { error: `копия review не совпала со снимком (${p})` };
    }
    const after = await this.status(git);
    if (!after) return { error: 'не удалось сверить копию review' };
    const got = after.map((e) => e.path).sort().join('\0');
    const want = Object.keys(target).sort().join('\0');
    if (got !== want) return { error: 'Git видит в копии review не тот набор изменённых файлов, что в снимке' };
    cs.applied = { versionId: v.id, files: target };
    cs.applying = null;
    this.opt.store.putCopy(rec.repo, cs);
    return { ok: true };
  }

  /**
   * Изменения именно этого задания — «до задания → после», без внешних программ
   * сравнения. Путь, не менявшийся до задания: diff относительно исходного коммита
   * из review (там ровно версия). Путь, изменённый до задания: сохранённое
   * содержимое «до» против содержимого в review — встроенным сравнением Git
   * (diff --no-index) двух временных файлов в папке данных Dashboard.
   */
  private async taskDiffs(v: ReviewVersion, task: TaskChange[]): Promise<ReviewPromptFile[]> {
    const rec = this.opt.pairs.get(v.repo)!;
    const review = rec.copies.review.path;
    const git = await this.safeGit(review);
    const out: ReviewPromptFile[] = [];
    for (const t of task) {
      this.check();
      const after = readContent(review, t.path);
      const afterData = 'error' in after ? null : after.data;
      const item: ReviewPromptFile = { path: t.path, change: t.change, prior: t.prior, sha256: 'error' in after ? null : after.sha, size: afterData?.length ?? 0, diff: null, skipped: null };
      if ('error' in after || !git) {
        item.skipped = 'не удалось прочитать файл';
      } else if (t.before === 'base') {
        if (t.change === 'added') {
          if (afterData && afterData.subarray(0, 8000).includes(0)) item.skipped = 'двоичный файл';
          else {
            const lines = (afterData ?? Buffer.alloc(0)).toString('utf8').split(/\r?\n/);
            if (lines.length && lines[lines.length - 1] === '') lines.pop();
            item.diff = `новый файл\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => '+' + l).join('\n')}`;
          }
        } else {
          const num = await git.run([...git.g, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--numstat', 'HEAD', '--', t.path]);
          if (num.code === 0 && /^-\t-\t/.test(num.stdout)) item.skipped = 'двоичный файл';
          else {
            const d = await git.run([...git.g, 'diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD', '--', t.path]);
            if (d.code !== 0) item.skipped = 'не удалось получить изменения';
            else item.diff = d.stdout.trimEnd();
          }
        }
      } else {
        const beforeData = t.before === null ? null : this.opt.store.blob(t.before);
        item.diff = await this.diffBuffers(beforeData, afterData, git);
        if (item.diff === null) item.skipped = (beforeData?.subarray(0, 8000).includes(0) || afterData?.subarray(0, 8000).includes(0)) ? 'двоичный файл' : 'не удалось получить изменения';
      }
      if (item.diff !== null && item.diff.length > DIFF_LIMIT) {
        item.diff = null;
        item.skipped = 'изменения слишком большие для одной проверки';
      }
      out.push(item);
    }
    return out;
  }

  private async diffBuffers(before: Buffer | null, after: Buffer | null, git: { run: GitRunner; g: string[] }): Promise<string | null> {
    return diffStates(git, this.opt.dataDir, before, after);
  }
}

/**
 * Git только для чтения: пустой каталог hooks, выключенные фильтры проекта
 * (их имена — из настроек, команды не запускаются), без внешних программ сравнения.
 * null — в настройках есть фильтры, которые нельзя безопасно выключить.
 */
export async function safeGitFor(git: JobGitRunner, dir: string, dataDir: string): Promise<{ run: GitRunner; g: string[] } | null> {
  const run = git.runner();
  const drivers = await filterDrivers(dir, run);
  if ('error' in drivers || drivers.unsafe.length) return null;
  const hooks = path.join(dataDir, 'empty-hooks');
  fs.mkdirSync(hooks, { recursive: true });
  const g = [
    '--literal-pathspecs', '-c', `core.hooksPath=${hooks}`, '-c', 'diff.external=', '-c', 'core.quotePath=false',
    ...drivers.all.flatMap((n) => ['-c', `filter.${n}.clean=`, '-c', `filter.${n}.smudge=`, '-c', `filter.${n}.process=`, '-c', `filter.${n}.required=false`]),
    '-C', dir
  ];
  return { run, g };
}

/** Разница двух состояний файла (null — файла нет): встроенное сравнение Git двух временных файлов, без внешних программ. */
export async function diffStates(git: { run: GitRunner; g: string[] }, dataDir: string, before: Buffer | null, after: Buffer | null): Promise<string | null> {
  {
    if (before?.subarray(0, 8000).includes(0) || after?.subarray(0, 8000).includes(0)) return null;
    const dir = path.join(dataDir, `review-diff-${randomBytes(6).toString('hex')}`);
    fs.mkdirSync(dir);
    try {
      const a = path.join(dir, 'before');
      const b = path.join(dir, 'after');
      fs.writeFileSync(a, before ?? Buffer.alloc(0));
      fs.writeFileSync(b, after ?? Buffer.alloc(0));
      // Те же безопасные настройки, но без -C копии: сравниваются только два временных файла.
      const g = git.g.slice(0, -2);
      const d = await git.run([...g, 'diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', a, b]);
      if (d.code !== 0 && d.code !== 1) return null;
      const body = d.stdout.split('\n');
      const at = body.findIndex((l) => l.startsWith('@@'));
      const head = `--- до задания${before === null ? ' (файла не было)' : ''}\n+++ после задания${after === null ? ' (файл удалён)' : ''}`;
      return at < 0 ? `${head}\n(содержимое не изменилось)` : `${head}\n${body.slice(at).join('\n').trimEnd()}`;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

/**
 * Изменения задания: состояние до (изменения относительно исходного коммита с
 * sha256) против состояния после. Путь, которого нет в состоянии, — содержимое
 * исходного коммита. Повторное изменение уже изменённого файла видно по sha256.
 */
export function taskChanges(before: SnapshotFile[], after: SnapshotFile[]): TaskChange[] {
  const b = new Map(before.map((f) => [f.path, f]));
  const a = new Map(after.map((f) => [f.path, f]));
  const out: TaskChange[] = [];
  for (const p of [...new Set([...b.keys(), ...a.keys()])].sort()) {
    const fb = b.get(p);
    const fa = a.get(p);
    if (fb && fa && fb.sha256 === fa.sha256) continue;
    const inBase = fa ? fa.status !== 'added' : fb!.status !== 'added';
    const existsBefore = fb ? fb.sha256 !== null : inBase;
    const existsAfter = fa ? fa.sha256 !== null : inBase;
    if (!existsBefore && !existsAfter) continue;
    out.push({
      path: p, change: !existsBefore ? 'added' : !existsAfter ? 'deleted' : 'modified',
      before: fb ? fb.sha256 : 'base', after: fa ? fa.sha256 : 'base', prior: !!fb
    });
  }
  return out;
}

/**
 * Ключ повторного использования результата проверки. Роли входят в идентичность
 * проверки (доработка 13.1): тот же результат при другой схеме проверяет другой
 * проверяющий. Для прежней схемы ключ прежний — записи без ролей (это всегда
 * прежняя схема) по-прежнему совпадают.
 */
export function reviewKey(afterFingerprint: string, beforeFingerprint: string, requirements: string, fixOf: string | null, roles?: Roles): string {
  const r = rolesOf(roles);
  const legacy = r.executor === LEGACY_ROLES.executor && r.reviewer === LEGACY_ROLES.reviewer;
  const parts: unknown[] = [afterFingerprint, beforeFingerprint, requirements, fixOf];
  if (!legacy) parts.push({ executor: r.executor, reviewer: r.reviewer });
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function fingerprint(baseCommit: string, files: { path: string; sha256: string | null }[]): string {
  return createHash('sha256').update(JSON.stringify([baseCommit, files.map((f) => [f.path, f.sha256])])).digest('hex');
}

/** Проверяющий: отдельная сессия без инструментов, ответ — структура проверки (текст JSON). */
export interface Reviewer {
  readonly agent: { isBusy(): boolean; hasActiveTurn(): boolean; shutdown(): Promise<boolean>; disposeSync(): void; connect(): Promise<boolean>; getStatus(): { connection: string; reason: string } };
  review(prompt: string): Promise<{ ok: true; text: string } | { ok: false; reason: string; stopped: boolean }>;
  stop(): Promise<boolean>;
}

/** Отдельная сессия Коди для проверки: одна на попытку, ответ — итоговое сообщение хода. */
export class CodeReviewer implements Reviewer {
  private readonly finals = new Map<string, string>();
  private readonly waiting = new Map<string, (ev: Extract<AgentEvent, { kind: 'turn' }>) => void>();
  private conv: string | null = null;

  constructor(readonly agent: CodexAgent) {
    agent.on('event', (ev) => {
      if (ev.kind === 'final') this.finals.set(ev.turnKey, ev.text);
      if (ev.kind !== 'turn' || !['completed', 'failed', 'stopped'].includes(ev.state)) return;
      const w = this.waiting.get(ev.turnKey);
      if (w) {
        this.waiting.delete(ev.turnKey);
        w(ev);
      }
    });
  }

  async review(prompt: string): Promise<{ ok: true; text: string } | { ok: false; reason: string; stopped: boolean }> {
    const conv = `review-${randomUUID()}`;
    this.conv = conv;
    try {
      const s = this.agent.send(conv, prompt);
      if (!s.ok) return { ok: false, reason: s.reason, stopped: false };
      const ev = await new Promise<Extract<AgentEvent, { kind: 'turn' }>>((resolve) => this.waiting.set(s.turnKey, resolve));
      const text = this.finals.get(s.turnKey);
      this.finals.delete(s.turnKey);
      if (ev.state !== 'completed') return { ok: false, reason: (ev.message ?? 'ошибка Codex').replace(/^Не передано:\s*/, ''), stopped: ev.state === 'stopped' };
      if (!text) return { ok: false, reason: 'Коди не вернул ответ', stopped: false };
      return { ok: true, text };
    } finally {
      this.conv = null;
    }
  }

  /** «Стоп» проверки. true — Codex подтвердил остановку. */
  async stop(): Promise<boolean> {
    if (this.conv) await this.agent.stop(this.conv);
    return !this.agent.hasActiveTurn();
  }
}

/**
 * Проверка Клодом (задача 13): отдельный экземпляр Claude Code в структурированном
 * режиме — без файловых инструментов и команд, только StructuredOutput по схеме
 * проверки. Новая сессия на каждую попытку; результат проверяется приложением
 * так же, как ответ Коди. Без структурированного результата — не проверка.
 */
export class ClaudeReviewer implements Reviewer {
  private readonly results = new Map<string, { structured: unknown; error: string | null }>();
  private readonly waiting = new Map<string, (ev: Extract<AgentEvent, { kind: 'turn' }>) => void>();
  private conv: string | null = null;
  readonly agent: ClaudeAgent;

  constructor(make: (hooks: { result(turnKey: string, structured: unknown, error: string | null): void }) => ClaudeAgent) {
    this.agent = make({ result: (k, structured, error) => this.results.set(k, { structured, error }) });
    this.agent.on('event', (ev) => {
      if (ev.kind !== 'turn' || !['completed', 'failed', 'stopped'].includes(ev.state)) return;
      const w = this.waiting.get(ev.turnKey);
      if (w) {
        this.waiting.delete(ev.turnKey);
        w(ev);
      }
    });
  }

  async review(prompt: string): Promise<{ ok: true; text: string } | { ok: false; reason: string; stopped: boolean }> {
    const conv = `review-${randomUUID()}`;
    this.conv = conv;
    try {
      const s = this.agent.send(conv, prompt);
      if (!s.ok) return { ok: false, reason: s.reason, stopped: false };
      const ev = await new Promise<Extract<AgentEvent, { kind: 'turn' }>>((resolve) => this.waiting.set(s.turnKey, resolve));
      const r = this.results.get(s.turnKey);
      this.results.delete(s.turnKey);
      if (ev.state !== 'completed') return { ok: false, reason: (ev.message ?? 'ошибка Claude Code').replace(/^Не передано:\s*/, ''), stopped: ev.state === 'stopped' };
      if (!r || r.error) return { ok: false, reason: `Клод не вернул результат проверки${r?.error ? ` (${r.error.slice(0, 200)})` : ''}`, stopped: false };
      if (r.structured === undefined || r.structured === null) return { ok: false, reason: 'Клод не вернул структурированный результат проверки', stopped: false };
      return { ok: true, text: JSON.stringify(r.structured) };
    } finally {
      this.conv = null;
    }
  }

  /** «Стоп» проверки. true — процесс Claude Code завершён (подтверждено). */
  async stop(): Promise<boolean> {
    if (this.conv) await this.agent.stop(this.conv);
    return !this.agent.hasActiveTurn();
  }
}
