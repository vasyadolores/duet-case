import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { HistoryStore, type HistoryItem } from '../src/main/history/historyStore';
import type { ReviewView } from '../src/shared/types';
import { execReportSummary } from '../src/shared/execReport';
import { contextEntries, INTERRUPTED, reconcile, type ReconcileDeps } from '../src/main/history/reconcile';

// История разговоров (задача 12): только временные папки, без моделей.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-history-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
const dir = () => {
  const d = path.join(root, String(++n));
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const id = (k: number) => `conv-00000000-0000-4000-8000-${String(k).padStart(12, '0')}`;
const user = (i: number, text: string): HistoryItem => ({ type: 'user', id: i, text, mode: 'kodi', at: '10:00', delivery: 'sent' });

describe('хранилище истории', () => {
  it('два разговора, проекты не смешиваются, последний открытый и «Не менять файлы» переживают перезапуск', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Первый', projectPath: 'C:\\Проекты\\A' });
    s.saveItem(id(1), user(1, 'Привет'));
    s.saveItem(id(1), { type: 'agent', id: 2, agent: 'kodi', turnKey: 't1', deltas: '', finals: ['**Ответ**'], state: 'completed', delivered: true, at: '10:01' });
    s.saveMeta(id(2), { title: 'Второй', projectPath: 'C:\\Проекты\\A', noChanges: true });
    s.saveItem(id(2), user(1, 'Вопрос'));
    s.saveMeta(id(3), { title: 'Другой проект', projectPath: 'C:\\Проекты\\B' });
    s.setLastOpened('C:\\Проекты\\A', id(1));
    s.flush();
    const again = new HistoryStore(d);
    const a = again.list('c:/проекты/a');
    expect(a.conversations.map((c) => c.title).sort()).toEqual(['Второй', 'Первый']);
    expect(a.lastOpened).toBe(id(1));
    expect(a.conversations.find((c) => c.id === id(2))!.noChanges).toBe(true);
    expect(again.list('C:\\Проекты\\B').conversations.map((c) => c.title)).toEqual(['Другой проект']);
    expect(again.list(null).conversations).toEqual([]);
    const one = again.load(id(1))!;
    expect(one.items.map((x) => x.type)).toEqual(['user', 'agent']);
    expect(one.notices).toEqual([]);
    // Снимок элемента заменяет прежний (последний снимок побеждает), порядок — по первому появлению.
    again.saveItem(id(1), { ...user(1, 'Привет'), delivery: 'refused' });
    expect(new HistoryStore(d).load(id(1))!.items[0]).toMatchObject({ id: 1, delivery: 'refused' });
  });

  it('оборванная последняя запись — неполный ответ; следующая запись не склеивается с обрывком', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Сбой', projectPath: null });
    s.saveItem(id(1), user(1, 'Начни'));
    s.saveItem(id(1), { type: 'agent', id: 2, agent: 'klod', turnKey: 't', deltas: 'Начало отв', finals: [], state: 'streaming', delivered: true, at: '10:00' });
    fs.appendFileSync(s.fileOf(id(1)), '{"v":1,"t":"item","item":{"type":"agent","id":2,"deltas":"Начало ответа и ещё');
    const r = new HistoryStore(d);
    const l = r.load(id(1))!;
    expect(l.truncated).toBe(true);
    expect(l.notices.join(' ')).toContain('оборвана');
    expect(l.items[1]).toMatchObject({ state: 'streaming', deltas: 'Начало отв' });
    r.saveItem(id(1), user(3, 'Дальше'));
    const l2 = new HistoryStore(d).load(id(1))!;
    expect(l2.items.map((x) => x.id)).toEqual([1, 2, 3]);
  });

  it('повреждённые записи и индекс: файл не удаляется, уведомление, остальные разговоры доступны; формат новее — не читается', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Целый', projectPath: null });
    s.saveItem(id(1), user(1, 'ок'));
    s.saveMeta(id(2), { title: 'Битый', projectPath: null });
    s.saveItem(id(2), user(1, 'до'));
    s.flush();
    const f2 = s.fileOf(id(2));
    fs.appendFileSync(f2, 'это не JSON\n');
    s.saveItem(id(2), user(2, 'после'));
    fs.appendFileSync(f2, JSON.stringify({ v: 99, t: 'item', item: { type: 'user', id: 9 } }) + '\n');
    fs.writeFileSync(path.join(d, 'history', 'index.json'), '{ повреждён');
    const before = fs.readFileSync(f2, 'utf8');
    const r = new HistoryStore(d);
    expect(r.notices.join(' ')).toContain('Индекс истории повреждён');
    expect(fs.readdirSync(path.join(d, 'history')).some((x) => x.startsWith('index.json.damaged-'))).toBe(true);
    expect(r.list(null).conversations.map((c) => c.title).sort()).toEqual(['Битый', 'Целый']);
    const bad = r.load(id(2))!;
    expect(bad.items.map((x) => x.id)).toEqual([1, 2]);
    expect(bad.notices.join(' ')).toContain('Не прочитано записей: 1');
    expect(bad.notices.join(' ')).toContain('более новой версии');
    expect(fs.readFileSync(f2, 'utf8')).toBe(before); // файл не переписан
    expect(r.load(id(1))!.notices).toEqual([]);
  });

  it('большой список — без чтения сообщений; сообщения читаются только при открытии', () => {
    const d = dir();
    const s = new HistoryStore(d);
    for (let i = 1; i <= 300; i++) {
      s.saveMeta(id(i), { title: `Разговор ${i}`, projectPath: 'C:\\P' });
      s.saveItem(id(i), user(1, `сообщение ${i}`));
    }
    s.flush();
    const r = new HistoryStore(d);
    expect(r.list('C:\\P').conversations).toHaveLength(300);
    expect(r.reads).toBe(0);
    r.load(id(150));
    expect(r.reads).toBe(1);
  });
});

describe('сверка истории с журналами', () => {
  const deps = (o: Partial<ReconcileDeps> = {}): ReconcileDeps => ({ reviewView: () => null, runState: () => 'completed', acceptedForTask: () => true, ...o });
  const task = (state: string, extra: Record<string, unknown> = {}): HistoryItem => ({
    type: 'task', id: 5, taskId: 'task-1', text: 'Добавь файл', at: '10:00',
    view: { taskId: 'task-1', conversationId: id(1), state, message: 'x', turnKey: 'turn-1', consent: state === 'awaiting_consent' ? { project: 'p', copyDir: 'c', tools: [] } : null, intent: 'change', question: state === 'awaiting_clarification' ? 'Обсудить или изменить?' : null, choices: state === 'awaiting_clarification', requests: 1, ...extra }
  });

  it('незавершённые задания — «Прервано закрытием»; старые подтверждения и уточнения не действуют; явное новое действие', () => {
    for (const st of ['analyzing', 'running', 'reviewing', 'accepting', 'awaiting_consent', 'awaiting_clarification']) {
      const [r] = reconcile([task(st)], deps());
      expect((r!.view as { state: string }).state, st).toBe('failed');
      expect(r!.view).toMatchObject({ message: INTERRUPTED, consent: null, question: null, choices: st === 'awaiting_clarification' || st === 'analyzing' });
      expect(r!.text).toBe('Добавь файл'); // исходное сообщение сохранено
    }
    const [a] = reconcile([{ type: 'agent', id: 2, agent: 'klod', turnKey: 't', deltas: 'Полови', finals: [], state: 'streaming', delivered: true, at: '' }], deps());
    expect(a).toMatchObject({ state: 'failed', message: 'Прервано закрытием — ответ неполный.', deltas: 'Полови' });
    const [u] = reconcile([{ ...user(1, 'Не дошло'), delivery: 'pending' }], deps());
    expect(u).toMatchObject({ delivery: 'refused' });
  });

  it('«выполнено» и «перенесено» — только по журналам; карточка проверки — из журнала версий', () => {
    const done = task('done', { message: 'Сделано · проверено Коди · перенесено.' });
    expect((reconcile([done], deps({ acceptedForTask: () => false }))[0]!.view as { message: string }).message).toBe('Задание завершено · перенос не подтверждён журналом.');
    expect((reconcile([done], deps())[0]!.view as { message: string }).message).toBe('Сделано · проверено Коди · перенесено.');
    const execDone = task('done', { message: 'Задание завершено · замечаний нет.' });
    expect((reconcile([execDone], deps({ runState: () => 'interrupted' }))[0]!.view as { message: string }).message).toContain('не подтверждено журналом');
    const fresh = { versionId: 'ver-1', state: 'no_issues', accept: { status: 'accepted', viewed: false } };
    const old = { type: 'review', id: 7, versionId: 'ver-1', at: '', view: { versionId: 'ver-1', state: 'reviewing', accept: { status: 'available', viewed: true } } } as HistoryItem;
    expect(reconcile([old], deps({ reviewView: () => fresh as never }))[0]!.view).toBe(fresh);
    const gone = reconcile([old], deps())[0]!.view as { state: string; accept: { status: string; viewed: boolean } };
    expect(gone).toMatchObject({ state: 'not_reviewed', accept: { status: 'unavailable', viewed: false } });
  });

  it('контекст для агентов: сообщения пользователя, ответы обсуждения, отчёт выполнения и итог проверки', () => {
    const items: HistoryItem[] = [
      user(1, 'Создай report.txt со строкой ABC-123'),
      { type: 'agent', id: 2, agent: 'klod', turnKey: 'disc', deltas: '', finals: ['Можно сделать.'], state: 'completed', delivered: true, at: '' },
      task('done', { turnKey: 'exec-1', message: 'Задание завершено · замечаний нет.' }),
      { type: 'agent', id: 6, agent: 'klod', turnKey: 'exec-1', deltas: '', finals: ['Создал report.txt.'], state: 'completed', delivered: true, at: '' },
      { type: 'review', id: 7, versionId: 'v', at: '', view: { state: 'no_issues', summary: 'Всё верно.', findings: [] } } as HistoryItem,
      { ...user(8, 'не дошло'), delivery: 'refused' }
    ];
    expect(contextEntries(items)).toEqual([
      { source: 'user', text: 'Создай report.txt со строкой ABC-123' },
      { source: 'klod', text: 'Можно сделать.' },
      { source: 'exec', text: 'Создал report.txt.' },
      { source: 'review', text: 'Проверка Коди (анализ изменений; команды и тесты не запускались): замечаний нет.\nВсё верно.' }
    ]);
  });
});

describe('повреждённые записи не блокируют историю (доработка 12.1)', () => {
  const review = (i: number, extra: Record<string, unknown> = {}): HistoryItem => ({
    type: 'review', id: i, versionId: 'ver-1', at: '',
    view: { versionId: 'ver-1', state: 'no_issues', findings: [], limitations: [], summary: 'ок', scope: { known: true, task: [], prior: [] }, accept: { status: 'accepted', files: [] }, details: { files: [], omitted: [] }, ...extra }
  });

  it('null, примитивы, массивы, неверные метаданные и неполные карточки между исправными записями — пропуск с уведомлением', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Исправный', projectPath: 'C:\\P' });
    s.saveItem(id(1), user(1, 'первое'));
    const f = s.fileOf(id(1));
    const junk = [
      'null', '42', '"строка"', 'true', '[]', '[{"v":1,"t":"item"}]',
      JSON.stringify({ v: 1, t: 'meta', meta: null }),
      JSON.stringify({ v: 1, t: 'meta', meta: { id: id(1), title: 5 } }),
      JSON.stringify({ v: 1, t: 'meta', meta: { id: id(2), title: 'Чужой', projectPath: null, createdAt: 'x', updatedAt: 'x', noChanges: false } }),
      JSON.stringify({ t: 'item', item: user(9, 'без версии') }),
      JSON.stringify({ v: 1, t: 'item', item: null }),
      JSON.stringify({ v: 1, t: 'item', item: { type: 'user', id: 3 } }),
      JSON.stringify({ v: 1, t: 'item', item: { type: 'task', id: 4, taskId: 't', text: 'x', at: '', view: null } }),
      JSON.stringify({ v: 1, t: 'item', item: { type: 'review', id: 5, versionId: 'ver-1', at: '', view: { versionId: 'ver-1', state: 'no_issues' } } }),
      JSON.stringify({ v: 1, t: 'item', item: { type: 'agent', id: 6, agent: 'kodi', turnKey: 't', deltas: '', finals: [1], state: 'completed', delivered: true, at: '' } }),
      JSON.stringify({ v: 1, t: 'item', item: { type: 'неизвестный', id: 7 } })
    ];
    fs.appendFileSync(f, junk.join('\n') + '\n');
    s.saveItem(id(1), user(2, 'второе'));
    s.saveItem(id(1), review(8));
    const before = fs.readFileSync(f, 'utf8');
    const l = new HistoryStore(d).load(id(1))!;
    expect(l.meta).toMatchObject({ id: id(1), title: 'Исправный' }); // чужие метаданные не перепривязали файл
    expect(l.items.map((x) => x.id)).toEqual([1, 2, 8]);
    expect(l.notices.join(' ')).toContain(`Не прочитано записей: ${junk.length - 1}`);
    expect(l.notices.join(' ')).toContain('чужим идентификатором разговора: 1');
    expect(fs.readFileSync(f, 'utf8')).toBe(before); // исходный файл сохранён
  });

  it('пересборка индекса продолжается по файлу с повреждёнными записями; чужие метаданные не создают разговор', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Первый', projectPath: null });
    s.saveItem(id(1), user(1, 'а'));
    s.saveMeta(id(2), { title: 'Второй', projectPath: null });
    fs.appendFileSync(s.fileOf(id(1)), ['null', '[1,2]', JSON.stringify({ v: 1, t: 'meta', meta: { id: id(3), title: 'Подмена', projectPath: null, createdAt: 'x', updatedAt: 'x', noChanges: false } })].join('\n') + '\n');
    // Файл без единой исправной записи метаданных — не превращается в разговор.
    fs.writeFileSync(path.join(d, 'history', 'conv', `${id(4)}.jsonl`), 'null\n42\n');
    fs.writeFileSync(path.join(d, 'history', 'index.json'), 'null');
    const r = new HistoryStore(d);
    expect(r.list(null).conversations.map((c) => [c.id, c.title]).sort()).toEqual([[id(1), 'Первый'], [id(2), 'Второй']]);
    expect(r.load(id(1))!.items.map((x) => x.id)).toEqual([1]);
  });

  it('повреждённая карточка не обрушивает сверку и сборку контекста', () => {
    const broken = { type: 'task', id: 4, taskId: 't', text: 'x', at: '', view: null } as unknown as HistoryItem;
    const odd = review(9, { findings: [null, { file: 3 }, { problem: 'настоящее замечание', file: 'a.txt', line: 2 }], state: 'changes_needed', summary: 7 });
    const out = reconcile([user(1, 'ок'), broken, odd], { reviewView: () => null, runState: () => null, acceptedForTask: () => false });
    expect(out[0]).toMatchObject({ type: 'user', id: 1 });
    expect(out[1]).toMatchObject({ type: 'error', id: 4 });
    expect(out[2]).toMatchObject({ type: 'review' });
    expect(contextEntries([user(1, 'ок'), out[1]!, odd])).toEqual([
      { source: 'user', text: 'ок' },
      { source: 'review', text: 'Проверка Коди (анализ изменений; команды и тесты не запускались): нужны исправления.\n- a.txt:2: настоящее замечание' }
    ]);
  });
});

describe('роли исполнителя и проверяющего в истории (задача 13)', () => {
  const task = (i: number, turnKey: string, roles?: { executor: 'kodi' | 'klod'; reviewer: 'kodi' | 'klod' }): HistoryItem => ({
    type: 'task', id: i, taskId: `task-${i}`, text: 'Измени', at: '10:00',
    view: { taskId: `task-${i}`, conversationId: id(1), state: 'done', message: 'Задание завершено · замечаний нет.', turnKey, consent: null, intent: 'change', question: null, choices: false, requests: 3, ...(roles ? { roles } : {}) }
  });
  const agent = (i: number, who: 'kodi' | 'klod', turnKey: string, text: string): HistoryItem => ({ type: 'agent', id: i, agent: who, turnKey, deltas: '', finals: [text], state: 'completed', delivered: true, at: '10:01' });
  const review = (i: number, roles?: { executor: 'kodi' | 'klod'; reviewer: 'kodi' | 'klod' }): HistoryItem => ({
    type: 'review', id: i, versionId: `ver-${i}`, at: '',
    view: { versionId: `ver-${i}`, state: 'no_issues', findings: [], limitations: [], summary: 'ок', scope: { known: true, task: [], prior: [] }, accept: { status: 'available', files: [] }, details: { files: [], omitted: [] }, ...(roles ? { roles } : {}) }
  });

  it('роли переживают перезапуск; контекст — по настоящим исполнителю и проверяющему; старые записи — по прежней схеме', () => {
    const d = dir();
    const s = new HistoryStore(d);
    s.saveMeta(id(1), { title: 'Роли', projectPath: null });
    const KODI = { executor: 'kodi' as const, reviewer: 'klod' as const };
    for (const it of [user(1, 'старое задание'), task(2, 't-old'), agent(3, 'klod', 't-old', 'Клод сделал'), review(4),
      user(5, 'новое задание'), task(6, 't-new', KODI), agent(7, 'kodi', 't-new', 'Коди сделал'), review(8, KODI)]) s.saveItem(id(1), it);
    const loaded = new HistoryStore(d).load(id(1))!;
    expect((loaded.items[5] as unknown as { view: { roles?: unknown } }).view.roles).toEqual(KODI);
    // Карточки проверки — по журналу версий: здесь журнал возвращает сохранённые карточки.
    const byVersion = (v: string) => (loaded.items.find((x) => x.type === 'review' && x.versionId === v) as { view: ReviewView } | undefined)?.view ?? null;
    const items = reconcile(loaded.items, { reviewView: byVersion, runState: () => 'completed', acceptedForTask: () => false });
    expect(contextEntries(items)).toEqual([
      { source: 'user', text: 'старое задание' },
      { source: 'exec', text: 'Клод сделал' },
      { source: 'review', text: 'Проверка Коди (анализ изменений; команды и тесты не запускались): замечаний нет.\nок' },
      { source: 'user', text: 'новое задание' },
      { source: 'exec-kodi', text: 'Коди сделал' },
      { source: 'review-klod', text: 'Проверка Клода (анализ изменений; команды и тесты не запускались): замечаний нет.\nок' }
    ]);
    // Старые записи не переписаны: ролей в них по-прежнему нет.
    expect((loaded.items[1] as unknown as { view: { roles?: unknown } }).view.roles).toBeUndefined();
  });
});

describe('сохранённый отчёт выполнения в виде итога по схеме (задача 14.3)', () => {
  it('пояснение вместо JSON — по точной схеме; JSON в обычном тексте и коде не трогается', () => {
    const j = JSON.stringify({ status: 'done', summary: 'Создал **auto-team.txt**.' });
    expect(execReportSummary(j)).toBe('Создал **auto-team.txt**.');
    expect(execReportSummary('  ' + j + '\n')).toBe('Создал **auto-team.txt**.');
    for (const t of [
      JSON.stringify({ status: 'done', summary: 'x', extra: 1 }), JSON.stringify({ status: 'maybe', summary: 'x' }), JSON.stringify({ status: 'done', summary: '' }),
      'Итог: ' + j, '```json\n' + j + '\n```', '{"status":"done",', '[1,2]', 'обычный ответ'
    ]) expect(execReportSummary(t), t).toBeNull();
    const items: HistoryItem[] = [
      { type: 'task', id: 1, taskId: 'task-1', text: 'Создай файл', at: '', view: { taskId: 'task-1', conversationId: id(1), state: 'done', message: 'Сделано', turnKey: 't-1', consent: null, intent: 'change', question: null, choices: false, requests: 3 } },
      { type: 'agent', id: 2, agent: 'klod', turnKey: 't-1', deltas: '', finals: [j], state: 'completed', delivered: true, at: '' },
      { type: 'agent', id: 3, agent: 'kodi', turnKey: 't-2', deltas: '', finals: ['Пример: `' + j + '`'], state: 'completed', delivered: true, at: '' }
    ];
    expect(contextEntries(items)).toEqual([
      { source: 'exec', text: 'Создал **auto-team.txt**.' },
      { source: 'kodi', text: 'Пример: `' + j + '`' } // обсуждение не меняется
    ]);
  });
});

describe('вопрос о переносе после перезапуска (задача 14.4)', () => {
  it('ожидающий вопрос больше не действует — ничего не переносится само', () => {
    const task = (state: 'pending' | 'unclear' | 'declined'): HistoryItem => ({ type: 'task', id: 1, taskId: 't', text: 'x', at: '', view: { taskId: 't', conversationId: id(1), state: 'done', message: 'Задание завершено · замечаний нет.', turnKey: null, consent: null, intent: 'change', question: null, choices: false, requests: 3, acceptQuestion: { versionId: 'ver-1', project: 'p', state } } });
    const deps = { reviewView: () => null, runState: () => 'completed', acceptedForTask: () => false };
    for (const s of ['pending', 'unclear'] as const) expect((reconcile([task(s)], deps)[0] as unknown as { view: { acceptQuestion: { state: string } } }).view.acceptQuestion.state).toBe('expired');
    expect((reconcile([task('declined')], deps)[0] as unknown as { view: { acceptQuestion: { state: string } } }).view.acceptQuestion.state).toBe('declined');
  });
});
