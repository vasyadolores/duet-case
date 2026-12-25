// Технический тестовый исполнитель. Не агент и не задание: он только
// выдаёт события прогресса и запускает один дочерний процесс, чтобы
// проверить управление процессами. Работает во временной папке, сеть не использует.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { argValue, intArg, requireWorkDir } from './sandbox.js';

const args = process.argv.slice(2);

function emit(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

let child: ChildProcess | null = null;

function main(): void {
  const workDir = requireWorkDir(argValue(args, '--work-dir'));
  const childScript = argValue(args, '--child-script');
  if (!childScript || !path.isAbsolute(childScript) || !fs.existsSync(childScript)) throw new Error('Не найден сценарий дочернего процесса');
  const steps = intArg(args, '--steps', 2, 1000, 20);
  const stepMs = intArg(args, '--step-ms', 20, 10_000, 600);

  emit({ type: 'hello', pid: process.pid });

  // Если управляющий модуль пропал (закрылся канал), исполнитель сам
  // завершает дочерний процесс и выходит. Это запасной путь, а не основной.
  // Работа начинается только по команде «go»: к этому моменту управляющий
  // модуль уже записал личность исполнителя по данным ОС.
  let started = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    if (!started && chunk.split('\n').some((l) => l.trim() === 'go')) {
      started = true;
      setTimeout(tick, stepMs);
    }
  });
  process.stdin.on('end', () => shutdown(3));

  let step = 0;
  const tick = (): void => {
    step += 1;
    fs.writeFileSync(path.join(workDir, 'progress.txt'), `${step}/${steps}\n`);
    if (step === 1) {
      child = spawn(process.execPath, [childScript, '--work-dir', workDir], {
        cwd: workDir,
        env: process.env,
        stdio: 'ignore',
        // Отделённый процесс не попадает в объект задания libuv (Windows), который
        // иначе завершил бы его вместе с исполнителем. Так он переживает
        // исполнителя, и проверяется именно управляющий модуль.
        detached: true,
        windowsHide: true,
        shell: false
      });
      if (child.pid !== undefined) emit({ type: 'child', pid: child.pid });
    }
    emit({ type: 'progress', step, total: steps, message: step === 1 ? 'Запущен дочерний процесс' : `Шаг ${step}` });
    if (step >= steps) {
      finish();
      return;
    }
    setTimeout(tick, stepMs);
  };
}

function finish(): void {
  const c = child;
  if (!c || c.exitCode !== null || c.signalCode !== null) {
    emit({ type: 'done' });
    process.exit(0);
  }
  c.once('exit', () => {
    emit({ type: 'done' });
    process.exit(0);
  });
  c.kill();
}

function shutdown(code: number): void {
  try {
    child?.kill();
  } finally {
    process.exit(code);
  }
}

try {
  main();
} catch (err) {
  process.stderr.write(String(err) + '\n');
  process.exit(2);
}
