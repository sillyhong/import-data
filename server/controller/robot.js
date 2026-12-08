const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getRobotReadTokenRequired } = require('../../config/environment');

function createRobotController(dependencies = {}) {
  const store = () => {
    if (dependencies.store) return dependencies.store;
    if (!fs.existsSync(path.resolve(__dirname, '../../my-robot/storage/index.js'))) {
      throw Object.assign(new Error('客户开发模块尚未部署；Import Data 采集功能不受影响。'), { status: 503 });
    }
    return require('../../my-robot/storage');
  };
  const runner = () => dependencies.runner || require('../task-runner');
  const environment = () => runner().getEnvironment();
  const readTokenRequired = dependencies.readTokenRequired || getRobotReadTokenRequired;
  const fail = (message, status = 400) => Object.assign(new Error(message), { status });
  function access(ctx, write = false) {
    const env = environment();
    if (!['local', 'production'].includes(env)) throw fail('后端执行环境未配置。', 503);
    if (env === 'production' && !write && readTokenRequired(env)) {
      const expected = Buffer.from(process.env.TASK_CONTROL_TOKEN || '');
      const supplied = Buffer.from(ctx.get('x-task-control-token') || '');
      if (!expected.length) throw fail('客户资料读取令牌尚未配置。', 503);
      if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) throw fail('客户资料读取令牌无效。', 401);
    }
    if (write) {
      try {
        const origin = new URL(ctx.get('origin'));
        if (!['http:', 'https:'].includes(origin.protocol)) throw new Error('invalid-origin');
      } catch (_) { throw fail('操作必须来自有效页面来源。', 403); }
    }
  }
  function body(ctx) {
    const value = ctx.request?.body;
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail('请求内容必须为对象。');
    return value;
  }
  function id(value) {
    if (typeof value !== 'string' || !/^(?:[1-9]\d{0,19}|[0-9a-f-]{36})$/.test(value)) throw fail('记录标识无效。');
    return value;
  }
  function query(ctx) {
    const input = ctx.query || {};
    const result = {};
    for (const key of ['scenarioId', 'state', 'platform', 'keyword']) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== 'string' || input[key].length > 200) throw fail('筛选内容无效或过长。');
        result[key] = input[key].trim();
      }
    }
    for (const [key, max, fallback] of [['page', 1000000, 1], ['pageSize', 100, 25]]) {
      const value = input[key] === undefined ? fallback : Number(input[key]);
      if (!Number.isSafeInteger(value) || value < 1 || value > max) throw fail('分页参数超出允许范围。');
      result[key] = value;
    }
    return result;
  }
  async function ready(ctx, write = false) { access(ctx, write); await store().initialize(); }
  return {
    async summary(ctx) { await ready(ctx); ctx.body = { ...(await store().summary(query(ctx))), environment: environment(), ready: true }; },
    async contacts(ctx) { await ready(ctx); ctx.body = await store().listContacts(query(ctx)); },
    async contact(ctx) {
      await ready(ctx);
      const scenarioId = query(ctx).scenarioId;
      const detail = await store().contactDetail(id(ctx.params.id), scenarioId);
      if (!detail) throw fail('找不到联系人记录。', 404);
      const templates = require('../../my-robot/utils/chatMessage');
      const row = detail.contact;
      if (row && scenarioId) {
        const scenario = store().registry.getScenario(scenarioId);
        if (scenario.platform === 'email') {
          const renderer = scenario.round === 1 ? templates.firstEmailMsg : scenario.round === 2 ? templates.secondEmailMsg : templates.thirdEmailMsg;
          detail.currentTemplate = { label: '当前模板预览，不能作为历史发送证据', recipient: row.email,
            subject: scenario.round === 2 ? '沿原开发信会话跟进，实际标题在执行时记录' : `Various Glass Accessories for Shower Door(To ${row.company || ''})`,
            body: renderer(row.name || '', row.company || '') };
        } else if (scenarioId.endsWith('.chat')) detail.currentTemplate = {
          label: '当前模板预览，不能作为历史发送证据', body: scenario.platform === 'tiktok' ? templates.ttfirstChatMsg : templates.firstChatMsg,
        };
      }
      ctx.body = detail;
    },
    async runs(ctx) { await ready(ctx); ctx.body = await store().listRuns(query(ctx)); },
    async run(ctx) { await ready(ctx); ctx.body = await store().runDetail(id(ctx.params.id)); if (!ctx.body) throw fail('找不到运行记录。', 404); },
    async initialize(ctx) { await ready(ctx, true); ctx.body = { ...(await store().summary({})), ready: true, environment: environment() }; },
    async preview(ctx) {
      await ready(ctx, true);
      const input = body(ctx);
      if (!['start', 'retry', 'continue'].includes(input.mode)) throw fail('请选择启动、重试或继续。');
      store().registry.getScenario(input.scenarioId);
      if (input.mode === 'continue') id(input.runId);
      else if (!Array.isArray(input.contactIds) || !input.contactIds.length || input.contactIds.length > 5000) throw fail('请选择 1 到 5000 条名单记录。');
      if (input.mode !== 'continue' && input.contactIds && (!Array.isArray(input.contactIds) || input.contactIds.some(value => !/^(?:[1-9]\d{0,19}|[0-9a-f-]{36})$/.test(String(value))))) throw fail('所选名单标识无效。');
      ctx.body = await store().previewSelection({ scenarioId: input.scenarioId, mode: input.mode,
        contactIds: input.mode === 'continue' ? undefined : input.contactIds?.map(String), runId: input.runId });
    },
    async execute(ctx) {
      await ready(ctx, true);
      const input = body(ctx);
      if (input.acknowledged !== true) throw fail('执行前须确认名单与实际动作。');
      const preview = await store().getPreview(id(input.previewId));
      const scenario = store().registry.getScenario(preview.taskId || preview.scenarioId);
      ctx.body = await runner().runTask(preview.taskId || scenario.taskId, { acknowledged: true, previewId: input.previewId });
      ctx.status = 202;
    },
    async reconcile(ctx) {
      await ready(ctx, true);
      const input = body(ctx);
      if (!['confirmed', 'not_submitted'].includes(input.result) || typeof input.note !== 'string' || !input.note.trim() || input.note.length > 1000) throw fail('核对需选择结果并填写 1 到 1000 字说明。');
      ctx.body = await store().reconcileAttempt(id(String(input.attemptId)), { result: input.result, note: input.note.trim() });
    },
  };
}

module.exports = { ...createRobotController(), createRobotController };
