import type { AgentEvent, AgentId, AgentTurnState, ChangeSet, ExecutorChoice, ReviewView, TaskView } from '../shared/types';
import { ACTIVE_TURN_STATES } from '../shared/types';

export type ChatItem =
  | { type: 'user'; id: number; text: string; mode: ExecutorChoice; at: string; delivery: 'pending' | 'sent' | 'refused'; note?: string; turnKey?: string; kind?: 'task'; taskId?: string }
  /** Задача по проекту: подтверждение, этапы и итог управляющего сценария; text — сохранённый текст для «Повторить». */
  | { type: 'task'; id: number; taskId: string; text: string; at: string; view: TaskView }
  | { type: 'agent'; id: number; agent: AgentId; turnKey: string; deltas: string; finals: string[]; state: AgentTurnState; delivered: boolean; message?: string; at: string }
  | { type: 'check'; id: number; runId: string; at: string }
  | { type: 'changes'; id: number; turnKey: string; changes: ChangeSet; at: string }
  /** Проверка версии Коди (задача 9): одна карточка на версию, обновляется на месте. */
  | { type: 'review'; id: number; versionId: string; view: ReviewView; at: string }
  | { type: 'error'; id: number; text: string };

export interface Conversation {
  id: string;
  title: string;
  items: ChatItem[];
  /** Папка проекта, в которой начат разговор. При смене проекта не меняется. */
  projectPath: string | null;
  /** false — разговор из истории, сообщения ещё не загружены (загружаются при открытии). */
  loaded?: boolean;
  /** Уведомления о повреждённых записях этого разговора (задача 12). */
  notices?: string[];
  /** Файл истории разговора — для подробностей. */
  historyFile?: string;
}

// Идентификаторы элементов уникальны и между запусками: история хранит элементы по ним.
let nextItemId = Date.now() * 1000;
export const newItemId = () => nextItemId++;
export const hm = () => new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
export const newConversationId = () => `conv-${crypto.randomUUID()}`;

/** Текст ответа: окончательные сообщения, а пока их нет — накопленный поток. */
export const agentText = (it: Extract<ChatItem, { type: 'agent' }>) => (it.finals.length ? it.finals.join('\n\n') : it.deltas);

/** Сообщение так и не дошло до агента: завершилось до подтверждения передачи. */
export const notDelivered = (it: Extract<ChatItem, { type: 'agent' }>) => !it.delivered && (it.state === 'failed' || it.state === 'stopped' || it.state === 'blocked');

export const isActiveTurn = (it: ChatItem): it is Extract<ChatItem, { type: 'agent' }> =>
  it.type === 'agent' && ACTIVE_TURN_STATES.includes(it.state);

/**
 * Применить событие агента. Событие меняет только свой разговор и только
 * элемент своего запуска (turnKey) — независимо от того, какой разговор открыт.
 */
export function applyAgentEvent(convs: Conversation[], ev: AgentEvent): Conversation[] {
  if (ev.kind === 'status') return convs;
  if (ev.kind === 'task') {
    const v = ev.task;
    return convs.map((c) => {
      if (c.id !== v.conversationId) return c;
      // Приёмка и повтор проверки продолжают то же задание без ответа исполнителя: его ключ сохраняется
      // (по нему отчёт исполнителя показывается компактно и сверяется с журналом выполнения).
      let items = c.items.map((it) => (it.type === 'task' && it.taskId === v.taskId ? { ...it, view: { ...it.view, ...v, turnKey: v.turnKey ?? it.view.turnKey } } : it));
      if (!items.some((it) => it.type === 'task' && it.taskId === v.taskId)) {
        const u = c.items.find((it): it is Extract<ChatItem, { type: 'user' }> => it.type === 'user' && it.taskId === v.taskId);
        items = [...items, { type: 'task', id: newItemId(), taskId: v.taskId, text: u?.text ?? '', at: hm(), view: v }];
      }
      // Ответ агента этого задания — для подписи «Передано» под сообщением (последнее сообщение задания).
      if (v.turnKey) {
        const lastUser = [...items].reverse().find((it) => it.type === 'user' && it.taskId === v.taskId);
        items = items.map((it) => (it === lastUser && it.type === 'user' && !it.turnKey ? { ...it, turnKey: v.turnKey! } : it));
      }
      // Изменение файлов выполняет Клод — подпись под сообщением это показывает.
      if (v.intent === 'change') items = items.map((it) => (it.type === 'user' && it.taskId === v.taskId ? { ...it, mode: 'klod', kind: 'task' } : it));
      return { ...c, items };
    });
  }
  if (ev.kind === 'review') {
    const v = ev.review;
    return convs.map((c) => {
      if (c.id !== ev.conversationId) return c;
      if (c.items.some((it) => it.type === 'review' && it.versionId === v.versionId)) {
        return { ...c, items: c.items.map((it) => (it.type === 'review' && it.versionId === v.versionId ? { ...it, view: v } : it)) };
      }
      return { ...c, items: [...c.items, { type: 'review', id: newItemId(), versionId: v.versionId, view: v, at: hm() }] };
    });
  }
  if (ev.kind === 'changes') {
    return convs.map((c) => (c.id !== ev.conversationId ? c
      : { ...c, items: [...c.items, { type: 'changes', id: newItemId(), turnKey: ev.turnKey, changes: ev.changes, at: hm() }] }));
  }
  return convs.map((c) => {
    if (c.id !== ev.conversationId) return c;
    const idx = c.items.findIndex((it) => it.type === 'agent' && it.turnKey === ev.turnKey);
    const items = [...c.items];
    if (idx < 0) {
      if (ev.kind !== 'turn') return c;
      items.push({ type: 'agent', id: newItemId(), agent: ev.agent, turnKey: ev.turnKey, deltas: '', finals: [], state: ev.state, delivered: ev.delivered, message: ev.message, at: hm() });
      return { ...c, items };
    }
    const it = items[idx] as Extract<ChatItem, { type: 'agent' }>;
    if (ev.kind === 'turn') items[idx] = { ...it, state: ev.state, delivered: it.delivered || ev.delivered, message: ev.message };
    else if (ev.kind === 'delta') items[idx] = { ...it, deltas: it.deltas + ev.text };
    else items[idx] = { ...it, finals: [...it.finals, ev.text] };
    return { ...c, items };
  });
}
