// Ссылки из ответов агентов (задача 8.6): открываются только по нажатию, только
// во внешнем браузере и только с протоколами http/https. Проверка одна и та же
// в окне (что показывать ссылкой) и в главном процессе (что открывать).

export const MAX_LINK_LENGTH = 2048;

export type LinkCheck = { ok: true; href: string } | { ok: false; reason: string };

export function checkExternalUrl(raw: unknown): LinkCheck {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_LINK_LENGTH) return { ok: false, reason: 'Недопустимая ссылка.' };
  // Пробелы и управляющие символы внутри адреса — признак подмены; такие ссылки не открываются.
  if (/[\s\u0000-\u001f\u007f]/.test(raw)) return { ok: false, reason: 'Недопустимая ссылка.' };
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'Недопустимая ссылка.' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, reason: 'Открываются только ссылки http и https.' };
  if (!u.hostname) return { ok: false, reason: 'Недопустимая ссылка.' };
  // Имя и пароль в адресе часто маскируют настоящий сайт.
  if (u.username || u.password) return { ok: false, reason: 'Ссылки с именем пользователя или паролем не открываются.' };
  return { ok: true, href: u.href };
}
