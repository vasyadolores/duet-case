import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathKey } from '../project/worktrees.js';

// История разговоров (задача 12): локально, в папке данных приложения.
//
// Формат — минимальный и устойчивый к сбоям, без новых зависимостей:
// - conv/<id>.jsonl — по файлу на разговор, только дописывание строк JSON
//   (метаданные разговора и снимки сообщений: каждая запись — полный снимок
//   элемента; при чтении берётся последний снимок каждого элемента). Авария
//   может оборвать лишь последнюю строку одного разговора; файлы не
//   переписываются и не удаляются;
// - index.json — кэш списка разговоров (атомарная запись); его можно
//   пересобрать по файлам разговоров, поэтому список не требует читать
//   сообщения, а повреждённый индекс не теряет историю.
// Версия формата — в каждой записи (v) и в индексе; записи новее известной не
// читаются и сообщаются. Хранятся только тексты чата и состояния карточек:
// без токенов, ключей, окружения процессов и ссылок авторизации.

export const HISTORY_FORMAT = 1;
const MAX_ITEM_BYTES = 1_000_000;
const CONV_ID = /^conv-[0-9a-f-]{36}$/;

export interface ConversationMeta {
  id: string;
  title: string;
  projectPath: string | null;
  createdAt: string;
  updatedAt: string;
  noChanges: boolean;
}

/** Элемент чата в хранилище: тип и числовой идентификатор; остальное — данные окна. */
export type HistoryItem = { type: string; id: number } & Record<string, unknown>;

type StoredRecord =
  | { v: number; t: 'meta'; meta: ConversationMeta }
  | { v: number; t: 'item'; item: HistoryItem };

interface IndexFile {
  version: number;
  conversations: Record<string, ConversationMeta>;
  /** Последний открытый разговор — по ключу проекта ('' — без проекта). */
  lastOpened: Record<string, string>;
}

export interface LoadedConversation {
  meta: ConversationMeta;
  items: HistoryItem[];
  /** Последняя запись оборвана (сбой при записи): последний ответ мог сохраниться не полностью. */
  truncated: boolean;
  notices: string[];
}

const projectKey = (p: string | null) => (p ? pathKey(p) : '');

/** Миграции записей: сейчас формат 1 — без изменений. Записи новее известного формата не читаются. */
function migrate(rec: StoredRecord): StoredRecord | null {
  if (rec.v > HISTORY_FORMAT) return null;
  return rec;
}

// Проверка содержимого файла (доработка 12.1): JSON.parse может вернуть null, примитив
// или массив, а приведение типов TypeScript содержимое не проверяет. Запись принимается,
// только если в ней есть всё, что нужно восстановлению и показу.
type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown) => x === null || isStr(x);
const isArr = (x: unknown): x is unknown[] => Array.isArray(x);

function validMeta(m: unknown, fileId: string): ConversationMeta | null {
  if (!isObj(m)) return null;
  // Метаданные с чужим идентификатором не перепривязывают файл к другому разговору.
  if (m.id !== fileId || !isStr(m.title) || !isStrOrNull(m.projectPath) || !isStr(m.createdAt) || !isStr(m.updatedAt) || typeof m.noChanges !== 'boolean') return null;
  return { id: m.id, title: m.title, projectPath: m.projectPath as string | null, createdAt: m.createdAt, updatedAt: m.updatedAt, noChanges: m.noChanges };
}

function validItem(it: unknown): HistoryItem | null {
  if (!isObj(it) || typeof it.id !== 'number' || !Number.isFinite(it.id) || !isStr(it.type)) return null;
  switch (it.type) {
    case 'user':
      return isStr(it.text) && isStr(it.mode) && isStr(it.at) && ['pending', 'sent', 'refused'].includes(it.delivery as string) ? (it as HistoryItem) : null;
    case 'agent':
      return (it.agent === 'kodi' || it.agent === 'klod') && isStr(it.turnKey) && isStr(it.deltas) && isArr(it.finals) && it.finals.every(isStr)
        && isStr(it.state) && typeof it.delivered === 'boolean' && isStr(it.at) ? (it as HistoryItem) : null;
    case 'task': {
      const v = it.view;
      return isStr(it.taskId) && isStr(it.text) && isStr(it.at) && isObj(v) && isStr(v.taskId) && isStr(v.conversationId) && isStr(v.state)
        && isStrOrNull(v.message) && isStrOrNull(v.turnKey) && (v.consent === null || (isObj(v.consent) && isStr(v.consent.project) && isStr(v.consent.copyDir) && isArr(v.consent.tools)))
        && (v.intent === null || v.intent === 'discuss' || v.intent === 'change') && isStrOrNull(v.question) && typeof v.choices === 'boolean' && typeof v.requests === 'number'
        ? (it as HistoryItem) : null;
    }
    case 'changes': {
      const c = it.changes;
      return isStr(it.turnKey) && isStr(it.at) && isObj(c) && isStr(c.dir) && isStr(c.baseCommit) && isArr(c.files) && c.files.every((f) => isObj(f) && isStr(f.path) && isStr(f.status) && isStr(f.kind))
        ? (it as HistoryItem) : null;
    }
    case 'review': {
      const v = it.view;
      if (!isStr(it.versionId) || !isStr(it.at) || !isObj(v) || v.versionId !== it.versionId || !isStr(v.state)) return null;
      const scope = v.scope;
      const accept = v.accept;
      const details = v.details;
      return isArr(v.findings) && isArr(v.limitations) && isObj(scope) && typeof scope.known === 'boolean' && isArr(scope.task) && isArr(scope.prior)
        && isObj(accept) && isStr(accept.status) && isArr(accept.files) && isObj(details) && isArr(details.files) && isArr(details.omitted)
        ? (it as HistoryItem) : null;
    }
    case 'error':
      return isStr(it.text) ? (it as HistoryItem) : null;
    default:
      return null;
  }
}

export class HistoryStore {
  readonly dir: string;
  readonly convDir: string;
  readonly indexFile: string;
  /** Сколько раз читались файлы разговоров (проверка ленивой загрузки). */
  reads = 0;
  /** Уведомления о повреждениях (без текстов сообщений). */
  readonly notices: string[] = [];
  private index: IndexFile;
  private readonly checkedTail = new Set<string>();
  private indexTimer: NodeJS.Timeout | null = null;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'history');
    this.convDir = path.join(this.dir, 'conv');
    this.indexFile = path.join(this.dir, 'index.json');
    fs.mkdirSync(this.convDir, { recursive: true });
    this.index = this.loadIndex();
  }

  private loadIndex(): IndexFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.indexFile, 'utf8')) as IndexFile;
      if (v && v.version === HISTORY_FORMAT && v.conversations && typeof v.conversations === 'object' && v.lastOpened && typeof v.lastOpened === 'object') return v;
      if (v && typeof v.version === 'number' && v.version > HISTORY_FORMAT) {
        this.notices.push('Индекс истории записан более новой версией Dashboard — он сохранён без изменений, список собран заново по файлам разговоров.');
      } else throw new Error('неверная структура');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return this.rebuild(false);
      if (!this.notices.length) this.notices.push('Индекс истории повреждён — он сохранён как копия для восстановления, список собран заново по файлам разговоров.');
    }
    // Повреждённый индекс не удаляется: копия рядом, затем пересборка.
    try {
      fs.copyFileSync(this.indexFile, `${this.indexFile}.damaged-${Date.now()}`);
    } catch {
      // нечего копировать
    }
    return this.rebuild(true);
  }

  /** Пересборка индекса по файлам разговоров (метаданные хранятся в самих файлах). */
  private rebuild(save: boolean): IndexFile {
    const idx: IndexFile = { version: HISTORY_FORMAT, conversations: {}, lastOpened: {} };
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.convDir).filter((n) => /^conv-[0-9a-f-]{36}\.jsonl$/.test(n));
    } catch {
      names = [];
    }
    for (const n of names) {
      const r = this.readFile(n.slice(0, -'.jsonl'.length));
      if (r?.meta) idx.conversations[r.meta.id] = r.meta;
    }
    if (save && names.length) this.writeIndex(idx);
    return idx;
  }

  private writeIndex(idx: IndexFile = this.index): void {
    const tmp = `${this.indexFile}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify(idx));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.indexFile);
  }

  /** Индекс пишется не на каждое сообщение: не чаще раза в 2 с и при закрытии. */
  private scheduleIndex(): void {
    if (this.indexTimer) return;
    this.indexTimer = setTimeout(() => {
      this.indexTimer = null;
      this.writeIndex();
    }, 2000);
    this.indexTimer.unref?.();
  }

  flush(): void {
    if (this.indexTimer) {
      clearTimeout(this.indexTimer);
      this.indexTimer = null;
    }
    this.writeIndex();
  }

  private file(id: string): string {
    if (!CONV_ID.test(id)) throw new Error('недопустимый идентификатор разговора');
    return path.join(this.convDir, `${id}.jsonl`);
  }

  private append(id: string, rec: StoredRecord): void {
    const f = this.file(id);
    // Если прошлый запуск оборвал последнюю строку, новая запись начинается с новой строки.
    if (!this.checkedTail.has(id)) {
      this.checkedTail.add(id);
      try {
        const st = fs.statSync(f);
        if (st.size > 0) {
          const fd = fs.openSync(f, 'r');
          const b = Buffer.alloc(1);
          fs.readSync(fd, b, 0, 1, st.size - 1);
          fs.closeSync(fd);
          if (b[0] !== 0x0a) fs.appendFileSync(f, '\n');
        }
      } catch {
        // файла ещё нет
      }
    }
    fs.appendFileSync(f, JSON.stringify(rec) + '\n');
  }

  /** Разговоры проекта (без чтения сообщений), новые сверху, и последний открытый. */
  list(projectPath: string | null): { conversations: ConversationMeta[]; lastOpened: string | null } {
    const key = projectKey(projectPath);
    const conversations = Object.values(this.index.conversations)
      .filter((m) => projectKey(m.projectPath) === key)
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
    const last = this.index.lastOpened[key] ?? null;
    return { conversations, lastOpened: last && this.index.conversations[last] ? last : null };
  }

  meta(id: string): ConversationMeta | null {
    return this.index.conversations[id] ?? null;
  }

  /** Создать или обновить метаданные разговора. */
  saveMeta(id: string, patch: { title?: string; noChanges?: boolean; projectPath?: string | null }): ConversationMeta {
    const now = new Date().toISOString();
    const prev = this.index.conversations[id];
    const meta: ConversationMeta = prev
      ? { ...prev, ...('title' in patch && patch.title !== undefined ? { title: patch.title } : {}), ...(patch.noChanges !== undefined ? { noChanges: patch.noChanges } : {}), ...('projectPath' in patch && patch.projectPath !== undefined ? { projectPath: patch.projectPath } : {}), updatedAt: now }
      : { id, title: patch.title ?? 'Разговор', projectPath: patch.projectPath ?? null, createdAt: now, updatedAt: now, noChanges: patch.noChanges ?? false };
    this.append(id, { v: HISTORY_FORMAT, t: 'meta', meta });
    this.index.conversations[id] = meta;
    this.writeIndex();
    return meta;
  }

  /** Снимок элемента чата (принятое сообщение, завершённый этап, черновик потокового ответа). */
  saveItem(id: string, item: HistoryItem): void {
    const meta = this.index.conversations[id];
    if (!meta) throw new Error('разговор не найден');
    const line = JSON.stringify({ v: HISTORY_FORMAT, t: 'item', item });
    if (line.length > MAX_ITEM_BYTES) throw new Error('слишком большой элемент');
    this.append(id, { v: HISTORY_FORMAT, t: 'item', item });
    meta.updatedAt = new Date().toISOString();
    this.scheduleIndex();
  }

  setLastOpened(projectPath: string | null, id: string): void {
    this.index.lastOpened[projectKey(projectPath)] = id;
    this.scheduleIndex();
  }

  /** Прочитать файл разговора: последний снимок каждого элемента в порядке появления. */
  private readFile(id: string): { meta: ConversationMeta | null; items: HistoryItem[]; truncated: boolean; bad: number; newer: number; foreign: number } | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file(id), 'utf8');
    } catch {
      return null;
    }
    this.reads++;
    const lines = text.split('\n');
    const endsWithNewline = text.endsWith('\n');
    if (endsWithNewline) lines.pop();
    let meta: ConversationMeta | null = null;
    const order: number[] = [];
    const items = new Map<number, HistoryItem>();
    let truncated = false;
    let bad = 0;
    let newer = 0;
    let foreign = 0;
    lines.forEach((line, i) => {
      if (!line.trim()) return;
      let raw: unknown;
      try {
        raw = JSON.parse(line);
      } catch {
        // Оборванная последняя строка — след сбоя записи, а не повреждение файла.
        if (i === lines.length - 1 && !endsWithNewline) truncated = true;
        else bad++;
        return;
      }
      // Структура — до миграции: объект с числовой версией и известным видом записи.
      if (!isObj(raw) || typeof raw.v !== 'number' || !Number.isFinite(raw.v) || (raw.t !== 'meta' && raw.t !== 'item')) {
        bad++;
        return;
      }
      const m = migrate(raw as unknown as StoredRecord);
      if (!m) {
        newer++;
        return;
      }
      if (m.t === 'meta') {
        const ok = validMeta(m.meta, id);
        if (ok) meta = ok;
        else if (isObj(m.meta) && isStr(m.meta.id) && m.meta.id !== id) foreign++;
        else bad++;
        return;
      }
      const it = validItem(m.item);
      if (!it) {
        bad++;
        return;
      }
      if (!items.has(it.id)) order.push(it.id);
      items.set(it.id, it);
    });
    return { meta, items: order.map((k) => items.get(k)!), truncated, bad, newer, foreign };
  }

  /** Сообщения разговора — только при открытии. Повреждённые строки пропускаются и сообщаются; файл не меняется. */
  load(id: string): LoadedConversation | null {
    const r = this.readFile(id);
    const meta = r?.meta ?? this.index.conversations[id] ?? null;
    if (!r || !meta) return null;
    const notices: string[] = [];
    if (r.bad) notices.push(`Не прочитано записей: ${r.bad} — они остались в файле разговора для восстановления.`);
    if (r.newer) notices.push(`Записей более новой версии Dashboard: ${r.newer} — они не показаны и сохранены.`);
    if (r.foreign) notices.push(`Записей с чужим идентификатором разговора: ${r.foreign} — они не применены и сохранены в файле.`);
    if (r.truncated) notices.push('Последняя запись оборвана сбоем при записи — последний ответ мог сохраниться не полностью.');
    return { meta, items: r.items, truncated: r.truncated, notices };
  }

  /** Путь к файлу разговора — для подробностей (без содержимого). */
  fileOf(id: string): string {
    return this.file(id);
  }
}
