import { describe, expect, it } from 'vitest';
import { checkExternalUrl, MAX_LINK_LENGTH } from '../src/shared/links';

// Ссылки из ответов агентов (задача 8.6): только http/https, без имени и пароля, без подмены.
describe('проверка внешних ссылок', () => {
  it('http и https открываются в нормализованном виде', () => {
    expect(checkExternalUrl('https://example.com/docs?a=1#x')).toEqual({ ok: true, href: 'https://example.com/docs?a=1#x' });
    expect(checkExternalUrl('http://example.com')).toEqual({ ok: true, href: 'http://example.com/' });
    expect(checkExternalUrl('HTTPS://Пример.рф/путь')).toMatchObject({ ok: true });
  });

  it('другие протоколы, имя и пароль, пробелы и управляющие символы — отказ', () => {
    for (const bad of [
      'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,<script>1</script>', 'vbscript:x',
      'ms-settings:', 'mailto:a@example.com', 'ftp://example.com/', 'chrome://settings', 'about:blank',
      'https://user:pw@example.com/', 'https://user@example.com/', 'http://', '/relative', 'example.com',
      'https://example.com/\nhttp://evil', 'https://exa mple.com', 'https://example.com/\u0000', ' https://example.com/',
      'https://example.com/' + 'a'.repeat(MAX_LINK_LENGTH), '', null, 42, { href: 'https://example.com' }
    ]) {
      expect(checkExternalUrl(bad).ok, String(bad)).toBe(false);
    }
  });
});
