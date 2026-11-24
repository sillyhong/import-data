const store = require('../../importgenius/hs/store');

function integer(value, fallback, min, max) {
  const number = Number(value === undefined ? fallback : value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw Object.assign(new Error(`分页参数须为 ${min} 到 ${max} 的整数。`), { status: 400 });
  }
  return number;
}

function respondError(ctx, error) {
  console.error('ImportGenius HS query failed:', error.code || error.status || 'query_error');
  ctx.status = error.status || (/TASK_ENV|database settings/.test(error.message) ? 503 : 500);
  ctx.body = { message: error.status ? error.message : ctx.status === 503 ? 'ImportGenius 数据库环境尚未配置。' : 'HS 分析查询失败，请检查数据库连接。' };
}

async function status(ctx) {
  try {
    ctx.body = await store.status();
  } catch (error) {
    respondError(ctx, error);
  }
}

async function companyDetail(ctx) {
  try {
    const id = String(ctx.params.id || '');
    if (!/^[1-9]\d{0,19}$/.test(id) || BigInt(id) > 18446744073709551615n) throw Object.assign(new Error('公司 ID 无效。'), { status: 400 });
    ctx.body = await store.companyDetail(id, {
      page: integer(ctx.query.page, 1, 1, 1000000),
      pageSize: integer(ctx.query.pageSize, 20, 1, 100),
    });
  } catch (error) {
    respondError(ctx, error);
  }
}

module.exports = { status, companyDetail };
