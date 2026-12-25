// Сборка помощника объектов задания Windows штатным компилятором C# из
// .NET Framework 4, который входит в состав Windows. Новых зависимостей нет.
// Вне Windows помощник не нужен: сборка пропускается.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Путь к csc.exe .NET Framework 4 (64-разрядный, затем 32-разрядный). */
export function findCsc() {
  const sys = process.env.SystemRoot ?? 'C:\\Windows';
  for (const fw of ['Framework64', 'Framework']) {
    const p = path.join(sys, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
    if (fs.existsSync(p)) return p;
  }
  return null;
}

/** Собрать исходник C# в консольный exe для x64. */
export function compileCs(source, out) {
  const csc = findCsc();
  if (!csc) throw new Error('Не найден csc.exe .NET Framework 4 (%SystemRoot%\\Microsoft.NET\\Framework64\\v4.0.30319)');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  try {
    execFileSync(csc, ['/nologo', '/target:exe', '/platform:x64', '/optimize+', '/warnaserror+', `/out:${out}`, source], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
  } catch (err) {
    throw new Error(`csc: ${String(err.stdout ?? '')}${String(err.stderr ?? '')}`.trim() || String(err));
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'win32') {
    console.log('build-jobhost: не Windows — помощник не собирается');
  } else {
    const out = compileCs(path.join(root, 'src', 'native', 'jobhost', 'JobHost.cs'), path.join(root, 'dist', 'jobhost', 'dashboard-jobhost.exe'));
    console.log(`build-jobhost: ${path.relative(root, out)}`);
  }
}
