const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { execFileSync, spawnSync } = require('node:child_process');
const { COMMANDS } = require('../../my-robot/commands');
const { TOOLS } = require('../../my-robot/tools');
const { getRobotCatalog, getRobotTask, getRobotTasks, validateRobotParams } = require('./catalog');
const { acquireRobotLock, createRobotOutputFilter, inspectRobotLists, LOCK_NAME, SERVICE_LOCK_NAME } = require('./runtime');
const { inspectEnvironment } = require('../../my-robot/preflight');

const ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(ROOT, 'my-robot/cli.js');

test('bundled integration ignores old external root and provides each original command', () => {
    const previous = process.env.MY_ROBOT_ROOT;
    process.env.MY_ROBOT_ROOT = '/missing-original-my-robot';
    try {
        const catalog = getRobotCatalog();
        assert.equal(catalog.robot.source, 'bundled');
        assert.equal(catalog.robot.root, path.join(ROOT, 'my-robot'));
        assert.equal(catalog.robot.available, true);
        assert.equal(Object.keys(COMMANDS).length, 12);
        for (const definition of Object.values(COMMANDS)) {
            assert.ok(getRobotTask(definition.taskId), definition.taskId);
            const task = catalog.tasks.find(item => item.id === definition.taskId);
            assert.equal(task?.available, true, definition.taskId);
        }
        assert.equal(new Set(getRobotTasks().map(task => task.id)).size, getRobotTasks().length);
    } finally {
        if (previous === undefined) delete process.env.MY_ROBOT_ROOT;
        else process.env.MY_ROBOT_ROOT = previous;
    }
});

test('all twelve CLI commands accept help and dry-run from another working directory', () => {
    for (const command of Object.keys(COMMANDS)) {
        const options = { cwd: os.tmpdir(), encoding: 'utf8', env: { ...process.env, TASK_ENV: 'local', MY_ROBOT_ROOT: '/missing-original' }, timeout: 15000 };
        assert.match(execFileSync(process.execPath, [CLI, command, '--help'], options), new RegExp(command));
        const report = JSON.parse(execFileSync(process.execPath, [CLI, command, '--dry-run'], options));
        assert.equal(report.ready, true, command);
        assert.equal(report.commands.length, 1);
        assert.equal(report.commands[0].name, command);
        assert.deepEqual(report.runtime, []);
    }
    const unknown = spawnSync(process.execPath, [CLI, '../email/emailApp.js', '--dry-run'], { cwd: os.tmpdir(), encoding: 'utf8' });
    assert.equal(unknown.status, 1);
});

test('legacy-tool allowlist supports help without loading business modules and rejects arbitrary paths', () => {
    for (const [name, tool] of Object.entries(TOOLS)) {
        assert.equal(getRobotTask(tool.taskId)?.legacyTool, true, name);
        const text = execFileSync(process.execPath, [CLI, 'tool', name, '--help'], { encoding: 'utf8', timeout: 10000 });
        assert.ok(text.includes(tool.script));
    }
    assert.throws(() => validateRobotParams('robot.tool.email-import', { acknowledged: true, write: true, script: '/tmp/custom.js' }), /工具参数/);
    assert.throws(() => validateRobotParams('robot.tool.ig-reset-preview', { acknowledged: true, write: true }), /工具参数/);
    assert.deepEqual(validateRobotParams('robot.tool.email-import', { acknowledged: true, write: false }), { acknowledged: true, write: false });
});

test('Appium service lock permits a concurrent device task but prevents duplicate service or business tasks', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-locks-'));
    let service, business;
    try {
        service = acquireRobotLock(directory, 'robot.android.appium');
        business = acquireRobotLock(directory, 'robot.tools.android');
        assert.ok(fs.existsSync(path.join(directory, LOCK_NAME)));
        assert.ok(fs.existsSync(path.join(directory, SERVICE_LOCK_NAME)));
        assert.throws(() => acquireRobotLock(directory, 'robot.facebook.chat'), /磁盘运行锁/);
        assert.throws(() => acquireRobotLock(directory, 'robot.android.appium'), /磁盘运行锁/);
    } finally {
        service?.release(); business?.release();
        fs.rmSync(directory, { recursive: true, force: true });
    }
});

test('output filter accepts controlled result paths and drops raw secrets and traversal', () => {
    const chunks = [];
    const filter = createRobotOutputFilter((_stream, text) => chunks.push(text));
    filter.write('stdout', 'cookie=private-value\n');
    filter.write('stdout', '__ROBOT_EVENT__{"type":"tool-result","filename":"../../credentials.json"}\n');
    filter.write('stdout', '__ROBOT_EVENT__{"type":"tool-result","filename":"reports/email-import_00000000-0000-4000-8000-000000000000.json"}\n');
    assert.equal(chunks.length, 1);
    assert.match(chunks[0], /my-robot\/reports\/email-import_/);
    assert.ok(!chunks.join('').includes('private-value'));
});

test('list inspection never evaluates JavaScript in an invalid list file', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-list-'));
    try {
        fs.mkdirSync(path.join(directory, 'facebook'));
        fs.writeFileSync(path.join(directory, 'facebook/FBFriendLists.js'), 'exports.names = []; throw new Error("MUST_NOT_EXECUTE");');
        const report = inspectRobotLists(directory);
        assert.equal(report.platforms[0].available, false);
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('global live preflight really probes both Chrome and Appium without creating a session', async () => {
    const requests = [];
    const server = http.createServer((request, response) => {
        requests.push(request.url);
        response.setHeader('Content-Type', 'application/json');
        response.end(JSON.stringify(request.url === '/json/version' ? { webSocketDebuggerUrl: 'ws://local-test' } : { value: { ready: true } }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const keys = ['MY_ROBOT_DEBUGGER_ADDRESS', 'MY_ROBOT_APPIUM_HOST', 'MY_ROBOT_APPIUM_PORT', 'MY_ROBOT_APPIUM_BASE_PATH'];
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    try {
        const port = server.address().port;
        process.env.MY_ROBOT_DEBUGGER_ADDRESS = `127.0.0.1:${port}`;
        process.env.MY_ROBOT_APPIUM_HOST = '127.0.0.1';
        process.env.MY_ROBOT_APPIUM_PORT = String(port);
        process.env.MY_ROBOT_APPIUM_BASE_PATH = '/wd/hub';
        const report = await inspectEnvironment({ live: true });
        assert.equal(report.ready, true);
        assert.equal(report.runtime.length, 2);
        assert.deepEqual(requests.sort(), ['/json/version', '/wd/hub/status']);
    } finally {
        for (const key of keys) {
            if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
        }
        await new Promise(resolve => server.close(resolve));
    }
});
