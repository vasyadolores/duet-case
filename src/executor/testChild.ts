// Дочерний процесс технической проверки. Намеренно «упрямый»: не следит за
// родителем и работает, пока его не завершат. Так проверяется, что управляющий
// модуль сам завершает всё дерево. Предел жизни — 5 минут на случай сбоя.
import fs from 'node:fs';
import path from 'node:path';
import { argValue, requireWorkDir } from './sandbox.js';

const MAX_LIFETIME_MS = 5 * 60_000;

try {
  const workDir = requireWorkDir(argValue(process.argv.slice(2), '--work-dir'));
  const file = path.join(workDir, 'child-heartbeat.txt');
  let n = 0;
  setInterval(() => {
    n += 1;
    try {
      fs.writeFileSync(file, `${process.pid} ${n} ${Date.now()}\n`);
    } catch {
      // Папку могли удалить — процесс всё равно ждёт завершения извне.
    }
  }, 200);
  setTimeout(() => process.exit(4), MAX_LIFETIME_MS).unref();
} catch (err) {
  process.stderr.write(String(err) + '\n');
  process.exit(2);
}
