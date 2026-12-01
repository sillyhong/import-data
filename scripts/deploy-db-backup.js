// Executed on the server with the currently deployed configuration. Credentials
// stay in the child environment rather than appearing in process arguments.
const { spawn } = require('child_process');
const path = require('path');
const configuration = require(path.resolve(process.env.DEPLOY_PROJECT || process.cwd(), 'config/environment'));

const db = configuration.getDatabaseSettings('importgenius', 'production');
const child = spawn('mysqldump', [
  `--host=${db.host}`, `--port=${db.port}`, `--user=${db.user}`,
  '--all-databases', '--single-transaction', '--quick', '--routines', '--events',
  '--triggers', '--no-tablespaces', '--set-gtid-purged=OFF',
], { env: { ...process.env, MYSQL_PWD: db.password }, stdio: ['ignore', 'inherit', 'inherit'] });
child.on('error', error => { console.error(`数据库备份启动失败：${error.message}`); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : code; });
