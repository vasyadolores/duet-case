// Итог файлового задания по известной схеме (задачи 14.2–14.3): общий для главного
// процесса и окна. Проверяется точная форма объекта, свободный текст не разбирается.

export type ExecStatus = 'done' | 'no_changes_needed' | 'not_done';

export function validateExecResult(v: unknown): { ok: true; status: ExecStatus; summary: string } | { ok: false; reason: string } {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return { ok: false, reason: 'исполнитель не сообщил итог' };
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'status,summary') return { ok: false, reason: 'итог исполнителя не по схеме' };
  if (o.status !== 'done' && o.status !== 'no_changes_needed' && o.status !== 'not_done') return { ok: false, reason: 'неизвестный итог исполнителя' };
  if (typeof o.summary !== 'string' || !o.summary.trim() || o.summary.length > 1000) return { ok: false, reason: 'итог исполнителя без пояснения' };
  return { ok: true, status: o.status, summary: o.summary.trim() };
}

/**
 * Текст, который целиком является итогом по схеме (JSON-объект ровно со status и summary),
 * — пояснение из него; иначе null. Так отчёт показывается без служебных данных, а JSON
 * внутри обычного текста или примера кода не затрагивается.
 */
export function execReportSummary(text: string): string | null {
  const t = text.trim();
  if (!t.startsWith('{') || !t.endsWith('}')) return null;
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return null;
  }
  const r = validateExecResult(v);
  return r.ok ? r.summary : null;
}
