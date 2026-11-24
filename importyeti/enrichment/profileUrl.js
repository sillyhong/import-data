const BASE_URL = 'https://www.importinfo.com';

function invalidProfile(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function parseImportInfoProfileUrl(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw invalidProfile('请先填写“ImportInfo 公司档案链接”，再执行补充任务。');
  }
  const input = value.trim();
  if (input.length > 512) throw invalidProfile('ImportInfo 公司档案链接不能超过 512 个字符。');
  const message = '请填写有效的 ImportInfo 公司档案链接，例如 https://www.importinfo.com/company-name；仅支持 HTTPS 单公司页面，不支持搜索页或 ImportYeti 链接。';
  if (/\s|[?#]/.test(input)) throw invalidProfile(message);
  let url;
  try {
    url = new URL(input);
  } catch (_) {
    throw invalidProfile(message);
  }
  if (url.protocol !== 'https:' || !['www.importinfo.com', 'importinfo.com'].includes(url.hostname.toLowerCase()) ||
      !/^\/[a-z0-9][a-z0-9-]*\/?$/i.test(url.pathname) || url.search || url.hash || url.username || url.password || url.port) {
    throw invalidProfile(message);
  }
  if (['search', 'manifest', 'login', 'pricing', 'register', 'companies', 'shippers', 'importers', 'vessels', 'contact', 'privacy', 'terms', 'faq'].includes(url.pathname.replace(/\//g, '').toLowerCase())) {
    throw invalidProfile(message);
  }
  return `${BASE_URL}${url.pathname.replace(/\/$/, '')}`;
}

function normalizeImportInfoParams(value = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidProfile('ImportInfo 任务参数格式错误。');
  if (value.profileUrl !== undefined && value.profileUrl !== null && typeof value.profileUrl !== 'string') {
    throw invalidProfile('ImportInfo 公司档案链接必须是字符串。');
  }
  if (value.profileUrl?.trim()) return { profileUrl: parseImportInfoProfileUrl(value.profileUrl) };
  const integer = (input, name, min, max, fallback) => {
    const parsed = input === undefined || input === null || input === '' ? fallback : Number(input);
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw invalidProfile(`${name} 必须是 ${min} 到 ${max} 之间的整数。`);
    return parsed;
  };
  if (value.retryFailed !== undefined && typeof value.retryFailed !== 'boolean') throw invalidProfile('retryFailed 必须是布尔值。');
  return {
    profileUrl: '',
    maxTargets: integer(value.maxTargets, 'maxTargets', 1, 1000, 100),
    delayMs: integer(value.delayMs, 'delayMs', 2000, 60000, 3000),
    retryFailed: value.retryFailed === true,
  };
}

module.exports = { parseImportInfoProfileUrl, normalizeImportInfoParams };
