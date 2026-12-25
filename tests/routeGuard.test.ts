import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RouteGuard } from '../src/main/agents/routeGuard';

const EXPECTED = '203.0.113.10';
const dirs: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-route-'));
  dirs.push(dir);
  return dir;
};

function deferredIp() {
  let resolve!: (ip: string) => void;
  const promise = new Promise<string>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

it('по умолчанию проверка выключена, выбранный IPv4 сохраняется отдельно', async () => {
  const lookup = vi.fn(async () => EXPECTED);
  const dir = temp();
  const guard = new RouteGuard(dir, vi.fn(), lookup);
  expect(guard.getView().state).toBe('off');
  expect(guard.requireRoute()).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  expect(() => guard.configure('::1')).toThrow('Введите IPv4');
  guard.configure(EXPECTED);
  await guard.requireRoute();
  const restored = new RouteGuard(dir, vi.fn(), lookup);
  expect(restored.getView()).toMatchObject({ expectedIp: EXPECTED, state: 'unchecked' });
  restored.configure(null);
  expect(new RouteGuard(dir, vi.fn(), lookup).getView().state).toBe('off');
});

it('каждый новый запрос проверяется заново, при ошибке и другом IP отправка запрещена', async () => {
  const lookup = vi.fn<() => Promise<string>>()
    .mockResolvedValueOnce(EXPECTED)
    .mockResolvedValueOnce('198.51.100.2')
    .mockRejectedValueOnce(new Error('сетевой сбой'))
    .mockResolvedValueOnce('not an ip')
    .mockResolvedValueOnce(EXPECTED);
  const guard = new RouteGuard(temp(), vi.fn(), lookup);
  guard.configure(EXPECTED);
  await guard.requireRoute();
  expect(guard.getView().state).toBe('verified');
  await expect(guard.requireRoute()).rejects.toThrow('отличается');
  expect(guard.getView().state).toBe('blocked');
  expect(JSON.stringify(guard.getView())).not.toContain('198.51.100.2');
  await expect(guard.requireRoute()).rejects.toThrow('Не удалось проверить');
  await expect(guard.requireRoute()).rejects.toThrow('Не удалось проверить');
  await guard.requireRoute();
  expect(guard.getView().state).toBe('verified');
  expect(lookup).toHaveBeenCalledTimes(5);
});

it('сон и смена настроек аннулируют уже начатую проверку', async () => {
  const a = deferredIp();
  const b = deferredIp();
  const lookup = vi.fn<() => Promise<string>>()
    .mockReturnValueOnce(a.promise)
    .mockReturnValueOnce(b.promise)
    .mockResolvedValue('198.51.100.2');
  const guard = new RouteGuard(temp(), vi.fn(), lookup);
  guard.configure(EXPECTED);
  const first = guard.requireRoute();
  expect(guard.requireRoute()).toBe(first);
  guard.setSuspended(true);
  await expect(guard.requireRoute()).rejects.toThrow('пробуждения');
  expect(lookup).toHaveBeenCalledTimes(1);
  guard.setSuspended(false);
  const second = guard.requireRoute();
  a.resolve(EXPECTED);
  await expect(first).rejects.toThrow('сброшена');
  expect(guard.getView().state).toBe('checking');
  guard.configure('198.51.100.2');
  b.resolve(EXPECTED);
  await expect(second).rejects.toThrow('сброшена');
  expect(guard.getView().state).toBe('unchecked');
  await guard.requireRoute();
  expect(guard.getView().state).toBe('verified');
});

it('повреждённый файл блокирует отправку до явного исправления', async () => {
  const dir = temp();
  fs.writeFileSync(path.join(dir, 'route-guard.json'), '{}');
  const lookup = vi.fn(async () => EXPECTED);
  const guard = new RouteGuard(dir, vi.fn(), lookup);
  await expect(guard.requireRoute()).rejects.toThrow('не читаются');
  expect(lookup).not.toHaveBeenCalled();
  guard.configure(EXPECTED);
  await guard.requireRoute();
  expect(guard.getView().state).toBe('verified');
});
