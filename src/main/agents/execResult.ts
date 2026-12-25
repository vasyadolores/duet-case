// Итог файлового задания (задача 14.2). Завершённый ответ модели — ещё не выполненная
// задача: исполнитель сообщает итог по строгой схеме, а приложение сверяет его с
// фактическими изменениями задания и ошибками инструментов. Свободный текст не
// разбирается: без структурированного итога — «Выполнение не подтверждено».

export { validateExecResult, execReportSummary, type ExecStatus } from '../../shared/execReport.js';

export const EXEC_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary'],
  properties: {
    status: { type: 'string', enum: ['done', 'no_changes_needed', 'not_done'] },
    summary: { type: 'string', maxLength: 1000 }
  }
} as const;

/** Итог хода исполнителя: структурированный ответ (как пришёл) и число ошибок инструментов. */
export interface ExecOutcomeRaw {
  structured: unknown;
  toolErrors: number;
}
