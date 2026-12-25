import type { ReviewView, TaskView } from '../../shared/types.js';
import { ACTIVE_TASK_STATES, ACTIVE_TURN_STATES, rolesOf } from '../../shared/types.js';
import { execReportSummary } from '../../shared/execReport.js';
import type { HistoryItem } from './historyStore.js';

// Сверка восстановленной истории с журналами (задача 12). История — запись того,
// что видел пользователь; источники истины о результатах — журналы версий,
// выполнения и переноса. Поэтому:
// - карточка проверки показывается по журналу версий и переноса (не по снимку);
// - «выполнено» и «перенесено» в итоге задания остаются только если журнал это подтверждает;
// - незавершённое задание — «Прервано закрытием · результат требует проверки»: ничего не
//   возобновляется, старые подтверждения и уточнения не действуют — предлагается
//   явное новое действие с исходным сообщением;
// - незавершённый ответ агента — неполный.

export const INTERRUPTED = 'Прервано закрытием · результат требует проверки.';

export interface ReconcileDeps {
  /** Актуальная карточка версии по журналу; null — версии нет в журнале. */
  reviewView: (versionId: string) => ReviewView | null;
  /** Итог запуска выполнения по журналу; null — записи нет. */
  runState: (turnKey: string) => string | null;
  /** Перенесена ли версия этого задания (журнал переноса). */
  acceptedForTask: (taskId: string) => boolean;
}

export function reconcile(items: HistoryItem[], deps: ReconcileDeps): HistoryItem[] {
  // Повреждённая карточка не обрушивает восстановление: вместо неё — короткая пометка.
  return items.map((it) => {
    try {
      return reconcileOne(it, deps);
    } catch {
      return { type: 'error', id: typeof it?.id === 'number' ? it.id : -1, text: 'Запись истории повреждена и не показана; файл разговора сохранён без изменений.' };
    }
  });
}

function reconcileOne(it: HistoryItem, deps: ReconcileDeps): HistoryItem {
  {
    if (it.type === 'user' && it.delivery === 'pending') {
      return { ...it, delivery: 'refused', note: 'Не отправлено: приложение закрылось. Отправьте сообщение снова, если нужно.' };
    }
    if (it.type === 'agent' && ACTIVE_TURN_STATES.includes(it.state as never)) {
      return { ...it, state: 'failed', message: 'Прервано закрытием — ответ неполный.' };
    }
    if (it.type === 'task') {
      const v = it.view as TaskView;
      // Вопрос о переносе (задача 14.4) после перезапуска не действует: ничего не переносится само.
      if (v.acceptQuestion && (v.acceptQuestion.state === 'pending' || v.acceptQuestion.state === 'unclear')) {
        it = { ...it, view: { ...v, acceptQuestion: { ...v.acceptQuestion, state: 'expired' } } };
        return reconcileOne(it, deps);
      }
      if (ACTIVE_TASK_STATES.includes(v.state)) {
        // Ни подтверждение, ни уточнение, ни этап не продолжаются: выбор — заново и явно.
        const ask = v.state === 'awaiting_clarification' || v.state === 'analyzing';
        return { ...it, view: { ...v, state: 'failed', message: INTERRUPTED, consent: null, question: null, choices: ask } };
      }
      if (v.state === 'done' && v.intent === 'change') {
        const text = v.message ?? '';
        if (/перенес/i.test(text) && !/не перенес|перенос не/i.test(text) && !deps.acceptedForTask(v.taskId)) {
          return { ...it, view: { ...v, message: 'Задание завершено · перенос не подтверждён журналом.' } };
        }
        if (v.turnKey && deps.runState(v.turnKey) !== 'completed') {
          return { ...it, view: { ...v, message: 'Состояние выполнения не подтверждено журналом — результат требует проверки.' } };
        }
      }
      return it;
    }
    if (it.type === 'review' && typeof it.versionId === 'string') {
      const fresh = deps.reviewView(it.versionId);
      if (fresh) return { ...it, view: fresh };
      const old = it.view as ReviewView;
      return {
        ...it,
        view: {
          ...old, state: 'not_reviewed', message: 'Версия не найдена в журнале — состояние проверки и переноса неизвестно.', canRetry: false,
          accept: { ...old.accept, status: 'unavailable', reason: 'версия не найдена в журнале', viewed: false }
        }
      };
    }
    return it;
  }
}

/**
 * Записи для контекста агентов (правила 8.5.1): кто что сказал, без служебных карточек.
 * Роли — из записи задания (задача 13); у старых записей их нет — прежняя схема
 * (выполнял Клод, проверял Коди), авторство не переписывается.
 */
export function contextEntries(items: HistoryItem[]): { source: 'user' | 'klod' | 'kodi' | 'exec' | 'exec-kodi' | 'review' | 'review-klod'; text: string }[] {
  const execTurns = new Map(items.filter((x) => x.type === 'task' && (x.view as TaskView).intent === 'change' && (x.view as TaskView).turnKey)
    .map((x) => [(x.view as TaskView).turnKey!, rolesOf((x.view as TaskView).roles).executor] as const));
  const out: { source: 'user' | 'klod' | 'kodi' | 'exec' | 'exec-kodi' | 'review' | 'review-klod'; text: string }[] = [];
  for (const it of items) {
    if (it.type === 'error') continue;
    if (it.type === 'user' && typeof it.text === 'string' && it.delivery !== 'refused') out.push({ source: 'user', text: it.text });
    else if (it.type === 'agent') {
      const finals = Array.isArray(it.finals) ? (it.finals as string[]) : [];
      // Отчёт выполнения, сохранённый как итог по схеме (до 14.3), — его пояснение.
      const isExec = execTurns.has(it.turnKey as string);
      const text = finals.length ? finals.map((f) => (isExec && typeof f === 'string' ? execReportSummary(f) ?? f : f)).join('\n\n') : '';
      if (!text) continue;
      const ex = execTurns.get(it.turnKey as string);
      out.push({ source: ex ? (ex === 'kodi' ? 'exec-kodi' : 'exec') : it.agent === 'kodi' ? 'kodi' : 'klod', text });
    } else if (it.type === 'review') {
      const v = it.view as ReviewView;
      if (v.state === 'no_issues' || v.state === 'changes_needed' || v.state === 'incomplete') {
        // Замечания из файла могут быть неполными — берутся только строковые поля.
        const findings = (Array.isArray(v.findings) ? v.findings : []).slice(0, 10)
          .filter((f) => f && typeof f === 'object' && typeof f.problem === 'string')
          .map((f) => `- ${typeof f.file === 'string' ? f.file : ''}${typeof f.line === 'number' ? `:${f.line}` : ''}: ${f.problem}`);
        const klod = rolesOf(v.roles).reviewer === 'klod';
        const who = klod ? 'Клода' : 'Коди';
        const lines = [`Проверка ${who} (анализ изменений; команды и тесты не запускались): ${v.state === 'no_issues' ? 'замечаний нет' : v.state === 'changes_needed' ? 'нужны исправления' : 'проверка не завершена'}.`, typeof v.summary === 'string' ? v.summary : '', ...findings];
        out.push({ source: klod ? 'review-klod' : 'review', text: lines.filter(Boolean).join('\n') });
      }
    }
  }
  return out;
}
