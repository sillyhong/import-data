const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('缺少未提交的客户开发目录时，任务目录仍可加载且相关任务明确禁用', () => {
  const root = path.resolve(__dirname, '../..');
  assert.equal(fs.existsSync(path.join(root, 'my-robot')), false);
  const script = `const x=require('./server/robot/catalog');const c=x.getRobotCatalog();if(c.robot.available || !c.tasks.length || c.tasks.some(t=>t.available))process.exit(2)`;
  const result = spawnSync(process.execPath, ['-e', script], { cwd: root, env: { ...process.env, TASK_ENV: 'local' }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('客户开发存储缺失时接口返回明确的 503', async () => {
  const { createRobotController } = require('../controller/robot');
  const controller = createRobotController({ runner: { getEnvironment: () => 'local' }, readTokenRequired: () => false });
  await assert.rejects(controller.summary({ query: {}, get: () => '' }), error => error.status === 503 && /尚未部署/.test(error.message));
});

test('普通任务结束不依赖机器人存储，缺少机器人存储时也不阻塞任务收尾', async () => {
  const { finishProgress } = require('./progress');
  const ordinary = { runId: 'ordinary', robotProgressExpected: false, status: 'success' };
  await finishProgress(ordinary);
  assert.equal(ordinary.progressPersistenceError, undefined);
  const robot = { runId: 'robot', robotProgressExpected: true, status: 'failed' };
  await finishProgress(robot);
  assert.match(robot.progressPersistenceError, /未能同步/);
});
