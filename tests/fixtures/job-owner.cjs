// «Владелец» объекта задания для проверки аварийного завершения: запускает
// дерево job-tree.mjs через собранный dist/main/controller/jobHost.js, печатает
// PID помощника и корня и ждёт, пока тест не завершит его аварийно.
//   node job-owner.cjs <pidfile>
const path = require('node:path');
const { JobProcess } = require(path.join(__dirname, '..', '..', 'dist', 'main', 'controller', 'jobHost.js'));

const job = new JobProcess({
  command: process.execPath,
  args: [path.join(__dirname, 'job-tree.mjs'), 'root', process.argv[2], 'stay'],
  cwd: __dirname,
  env: process.env
});
job.stdout.on('data', (d) => {
  if (String(d).includes('tree-ready')) process.stdout.write(JSON.stringify({ helper: job.helperPid, root: job.pid }) + '\n');
});
void job.ready.then((ok) => {
  if (!ok) {
    process.stderr.write(String(job.failure) + '\n');
    process.exit(2);
  }
});
setInterval(() => {}, 1000);
