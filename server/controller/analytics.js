const crypto = require('node:crypto');
const configuration = require('../../config/environment');
const analytics = require('../analytics/nginx-access');

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function dateParameter(value, label) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw invalid(`${label}必须使用 YYYY-MM-DD 格式。`);
  const date = new Date(`${value}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) throw invalid(`${label}不是有效日期。`);
  return value;
}

function defaultDates() {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date());
  const yesterday = new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 29);
  return { from: yesterday.toISOString().slice(0, 10), to: today };
}

async function pageView(ctx) {
  const pagePath = String(ctx.query?.path || '');
  if (!pagePath.startsWith('/') || pagePath.length > 255 || /[\u0000-\u001f\u007f?#]/.test(pagePath)) {
    throw invalid('访问页面路径格式无效。');
  }
  ctx.set('Cache-Control', 'no-store');
  ctx.status = 204;
}

function requireSummaryToken(ctx) {
  if (configuration.getTaskEnvironment() !== 'production') return;
  const expected = Buffer.from(process.env.TASK_CONTROL_TOKEN || '');
  const supplied = Buffer.from(ctx.get('x-task-control-token') || '');
  if (!expected.length) throw Object.assign(new Error('访问分析读取令牌尚未配置。'), { status: 503 });
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) {
    throw Object.assign(new Error('访问分析读取令牌无效。'), { status: 401 });
  }
}

async function summary(ctx) {
  requireSummaryToken(ctx);
  const defaults = defaultDates();
  const from = ctx.query?.from === undefined ? defaults.from : dateParameter(ctx.query.from, '开始日期');
  const to = ctx.query?.to === undefined ? defaults.to : dateParameter(ctx.query.to, '结束日期');
  if (from > to) throw invalid('开始日期必须早于或等于结束日期。');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 90) throw invalid('单次查询范围最多 90 天。');
  ctx.set('Cache-Control', 'no-store');
  ctx.body = await analytics.getSummary(from, to);
}

module.exports = { pageView, summary, requireSummaryToken };
