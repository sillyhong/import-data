const local = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const prefix = local ? '' : '/api';

async function request(path, control = {}, body) {
  const response = await fetch(`${prefix}/robot${path}`, {
    ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    headers: {
      ...(control.token ? { 'X-Task-Control-Token': control.token } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || result.message || `请求失败（HTTP ${response.status}）`);
  return result;
}

function query(filters = {}) {
  const params = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => {
    if (value !== '' && value !== undefined && value !== null) params.set(key, String(value));
  });
  return params.toString() ? `?${params}` : '';
}

export const getRobotSummary = (filters, control) => request(`/summary${query(filters)}`, control);
export const getRobotContacts = (filters, control) => request(`/contacts${query(filters)}`, control);
export const getRobotContact = (id, scenarioId, control) => request(`/contacts/${encodeURIComponent(id)}${query({ scenarioId })}`, control);
export const getRobotRuns = (filters, control) => request(`/runs${query(filters)}`, control);
export const getRobotRun = (id, control) => request(`/runs/${encodeURIComponent(id)}`, control);
export const previewRobotSelection = (selection, control) => request('/preview', control, selection);
export const executeRobotSelection = (previewId, control) => request('/execute', control, { previewId, acknowledged: true });
export const initializeRobot = control => request('/initialize', control, {});
export const reconcileRobotAttempt = (result, control) => request('/reconcile', control, result);
