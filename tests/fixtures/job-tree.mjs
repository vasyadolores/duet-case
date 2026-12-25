// Дерево процессов для проверок объекта задания. Сеть не использует.
//   job-tree.mjs root <pidfile> [stay|exit]  — корень: запускает «ребёнка» и «связного»;
//                                              stay — работает дальше, exit — выходит, оставив потомков
//   job-tree.mjs child <pidfile>             — «ребёнок»: работает, пока его не завершат
//   job-tree.mjs relay <pidfile>             — запускает отделённого «внука» и сразу выходит
//   job-tree.mjs grandchild <pidfile>        — «внук»: работает отдельно, его родителя уже нет
//   job-tree.mjs marker <file>               — записывает файл (проверка, что процесс работал)
// Каждый процесс дописывает в pidfile строку «роль pid». Предел жизни — 2 минуты.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const [role, file, mode] = process.argv.slice(2);
const self = fileURLToPath(import.meta.url);
const note = () => fs.appendFileSync(file, `${role} ${process.pid}\n`);
const start = (r) => spawn(process.execPath, [self, r, file], { stdio: 'ignore', detached: true, windowsHide: true });
const stay = () => {
  setInterval(() => {}, 1000);
  setTimeout(() => process.exit(9), 120_000);
};

if (role === 'marker') {
  fs.writeFileSync(file, String(process.pid));
} else if (role === 'root') {
  note();
  start('child');
  start('relay');
  // Выход (режим exit) — когда потомки записали свои PID.
  const wait = setInterval(() => {
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    if (lines.some((l) => l.startsWith('child ')) && lines.some((l) => l.startsWith('grandchild '))) {
      clearInterval(wait);
      process.stdout.write('tree-ready\n');
      if (mode === 'exit') process.exit(0);
    }
  }, 50);
  if (mode !== 'exit') stay();
} else if (role === 'relay') {
  note();
  start('grandchild').on('spawn', () => setTimeout(() => process.exit(0), 200));
} else {
  note();
  stay();
}
