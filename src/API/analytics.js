const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const prefix = isLocal ? '' : '/api';

export async function getWebsiteAnalytics(params = {}, token = '') {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  });
  const response = await fetch(`${prefix}/analytics/summary?${query}`, {
    cache: 'no-store',
    headers: token ? { 'X-Task-Control-Token': token } : {},
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `访问统计读取失败（HTTP ${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return body;
}

export async function getWebsiteAnalyticsPaths(params = {}, token = '') {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  });
  const response = await fetch(`${prefix}/analytics/pages?${query}`, {
    cache: 'no-store',
    headers: token ? { 'X-Task-Control-Token': token } : {},
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `页面路径读取失败（HTTP ${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return body;
}

export async function getWebsiteAnalyticsPathSources(params = {}, token = '') {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  });
  const response = await fetch(`${prefix}/analytics/page-sources?${query}`, {
    cache: 'no-store',
    headers: token ? { 'X-Task-Control-Token': token } : {},
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `页面来源读取失败（HTTP ${response.status}）`);
    error.status = response.status;
    throw error;
  }
  return body;
}

export async function getWebsiteAnalyticsIps(params = {}, token = '') {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== null && value !== '') query.set(key, String(value));
  });
  const response = await fetch(prefix + '/analytics/ips?' + query, {
    cache: 'no-store',
    headers: { 'X-Analytics-IP-Token': token },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || ('IP 明细读取失败（HTTP ' + response.status + '）'));
    error.status = response.status;
    throw error;
  }
  return body;
}

export async function lookupWebsiteAnalyticsGeoIp(visitorKey, token = '') {
  const response = await fetch(prefix + '/analytics/geoip/lookup', {
    method: 'POST',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      'X-Analytics-IP-Token': token,
    },
    body: JSON.stringify({ visitorKey }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || ('地域查询失败（HTTP ' + response.status + '）'));
    error.status = response.status;
    throw error;
  }
  return body;
}

export function recordPageView(pathname, { referrer = '' } = {}) {
  if (typeof pathname !== 'string' || !/^\/app(?:\/|$)/.test(pathname)) return;
  const query = new URLSearchParams({ path: pathname });
  if (referrer) query.set('referrer', referrer);
  fetch(`${prefix}/analytics/page-view?${query}`, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'same-origin',
    keepalive: true,
  }).catch(() => {});
}
