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

function requireIpAnalyticsToken(ctx) {
  if (configuration.getTaskEnvironment() !== 'production') return;
  const expected = String(configuration.getDataSourceOption(
    'importgenius', 'IMPORTGENIUS_ANALYTICS_IP_TOKEN', ''
  ) || '');
  if (expected.length < 32 || /^replace-/i.test(expected)) {
    throw Object.assign(new Error('生产环境未配置有效的 IP 分析访问令牌（至少 32 个字符）。'), { status: 503 });
  }
  const actual = String(ctx.get('x-analytics-ip-token') || '');
  const expectedBuffer = Buffer.from(expected);
  const actualBuffer = Buffer.from(actual);
  if (
    !actual ||
    actualBuffer.length !== expectedBuffer.length ||
    !crypto.timingSafeEqual(actualBuffer, expectedBuffer)
  ) {
    throw Object.assign(new Error('IP 分析访问令牌无效。'), { status: 401 });
  }
}

function positiveInteger(value, fallback, maximum, label) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw invalid(label + '必须是正整数。');
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1 || number > maximum) throw invalid(label + '超出范围。');
  return number;
}

function analyticsRange(ctx) {
  const defaults = defaultDates();
  const from = ctx.query?.from === undefined ? defaults.from : dateParameter(ctx.query.from, '开始日期');
  const to = ctx.query?.to === undefined ? defaults.to : dateParameter(ctx.query.to, '结束日期');
  if (from > to) throw invalid('开始日期必须早于或等于结束日期。');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 90) throw invalid('单次查询范围最多 90 天。');
  return { from, to };
}

function pagePathParameter(value, label = '页面路径') {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 255 || /[\u0000-\u001f\u007f?#]/.test(value)) {
    throw invalid(`${label}格式无效。`);
  }
  return value;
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

async function ipSummary(ctx) {
  ctx.set('Cache-Control', 'no-store');
  requireIpAnalyticsToken(ctx);
  const defaults = defaultDates();
  const from = ctx.query?.from === undefined ? defaults.from : dateParameter(ctx.query.from, '开始日期');
  const to = ctx.query?.to === undefined ? defaults.to : dateParameter(ctx.query.to, '结束日期');
  if (from > to) throw invalid('开始日期必须早于或等于结束日期。');
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > 90) throw invalid('单次查询范围最多 90 天。');
  const page = positiveInteger(ctx.query?.page, 1, 1_000_000, '页码');
  const pageSize = positiveInteger(ctx.query?.pageSize, 20, 100, '每页条数');
  if (![10, 20, 50, 100].includes(pageSize)) throw invalid('每页条数仅支持 10、20、50 或 100。');
  ctx.body = await analytics.getIpSummary(from, to, page, pageSize);
}

async function pagePaths(ctx) {
  requireSummaryToken(ctx);
  ctx.set('Cache-Control', 'no-store');
  const { from, to } = analyticsRange(ctx);
  const search = ctx.query?.q === undefined ? '' : ctx.query.q;
  if (typeof search !== 'string' || search.length > 255 || /[\u0000-\u001f\u007f]/.test(search)) {
    throw invalid('页面路径搜索词格式无效。');
  }
  const page = positiveInteger(ctx.query?.page, 1, 1_000_000, '页码');
  const pageSize = positiveInteger(ctx.query?.pageSize, 20, 100, '每页条数');
  if (![10, 20, 50, 100].includes(pageSize)) throw invalid('每页条数仅支持 10、20、50 或 100。');
  ctx.body = await analytics.getPagePaths(from, to, search.trim(), page, pageSize);
}

async function pagePathSources(ctx) {
  requireSummaryToken(ctx);
  ctx.set('Cache-Control', 'no-store');
  const { from, to } = analyticsRange(ctx);
  const pagePath = pagePathParameter(ctx.query?.path);
  const referrerPage = positiveInteger(ctx.query?.referrerPage, 1, 1_000_000, '来源页码');
  const referrerPageSize = positiveInteger(ctx.query?.referrerPageSize, 20, 100, '来源每页条数');
  const geoPage = positiveInteger(ctx.query?.geoPage, 1, 1_000_000, '地域页码');
  const geoPageSize = positiveInteger(ctx.query?.geoPageSize, 20, 100, '地域每页条数');
  if (![10, 20, 50, 100].includes(referrerPageSize) || ![10, 20, 50, 100].includes(geoPageSize)) {
    throw invalid('每页条数仅支持 10、20、50 或 100。');
  }
  ctx.body = await analytics.getPagePathSources(from, to, pagePath, {
    referrerPage,
    referrerPageSize,
    geoPage,
    geoPageSize,
  });
}

function validateWriteOrigin(ctx) {
  const origin = ctx.get('origin');
  if (!origin) throw Object.assign(new Error('写操作必须提供 Origin 请求头。'), { status: 403 });
  try { new URL(origin); } catch (_) {
    throw Object.assign(new Error('请求来源无效。'), { status: 403 });
  }
}

async function lookupGeoIpNow(ctx) {
  ctx.set('Cache-Control', 'no-store');
  requireIpAnalyticsToken(ctx);
  validateWriteOrigin(ctx);
  const visitorKey = ctx.request.body?.visitorKey;
  if (typeof visitorKey !== 'string' || !/^[a-f0-9]{64}$/i.test(visitorKey)) {
    throw invalid('访客标识格式无效。');
  }
  ctx.body = await analytics.lookupGeoIpNow(visitorKey);
}

module.exports = { pageView, summary, ipSummary, pagePaths, pagePathSources, lookupGeoIpNow, requireSummaryToken };
