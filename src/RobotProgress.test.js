import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import RobotProgress from './RobotProgress';
import * as api from './API/robot';

jest.mock('./API/robot', () => ({
  getRobotSummary: jest.fn(), getRobotContacts: jest.fn(), getRobotContact: jest.fn(), getRobotRun: jest.fn(),
  previewRobotSelection: jest.fn(), executeRobotSelection: jest.fn(), initializeRobot: jest.fn(), reconcileRobotAttempt: jest.fn(),
}));
const scenario = { id: 'email.first', label: 'Gmail 首轮邮件', platform: 'email', channel: 'email', round: 1, total: 2, pending: 1, confirmed: 0, legacyProcessed: 1, failed: 0, uncertain: 0, running: 0 };
const android = { ...scenario, id: 'tiktok.android', platform: 'tiktok', channel: 'android', label: 'TikTok Android 关注', round: null };
const rows = [{ id: 'contact-1', name: 'Alice', email: 'alice@example.test', company: 'Company A', state: 'pending', legacyFlags: {}, version: 1 }, { id: 'contact-2', name: 'Bob', state: 'legacy', legacyFlags: { hasUsed: true }, version: 2 }];
const summary = extra => ({ ready: true, environment: 'local', scenarios: [scenario, android], runs: [], importedAt: '2026-10-31T01:00:00Z', ...extra });
const preview = extra => ({ id: 'preview-1', scenarioId: scenario.id, mode: 'start', eligibleCount: 1, skippedCount: 0, uncertainCount: 0, expiresAt: '2099-01-01T00:00:00Z', items: [{ id: rows[0].id, name: 'Alice', state: 'pending' }], ...extra });
const renderPage = props => render(<RobotProgress environment="local" {...props} />);
const ready = () => screen.findByRole('button', { name: 'Alice' });
function selectAlice() { fireEvent.click(screen.getByRole('checkbox', { name: '选择 Alice' })); }
function acknowledge() { fireEvent.click(screen.getByRole('checkbox', { name: '我已核对所选名单、场景与实际动作，确认执行' })); }
async function selectOption(label, name) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
  const choices = await screen.findAllByText(name);
  fireEvent.click(choices.find(node => node.closest('.ant-select-item-option')) || choices[choices.length - 1]);
}

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: query => ({ matches: false, media: query, onchange: null, addListener: jest.fn(), removeListener: jest.fn(), addEventListener: jest.fn(), removeEventListener: jest.fn(), dispatchEvent: jest.fn() }) });
});
beforeEach(() => {
  jest.resetAllMocks();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  api.getRobotSummary.mockResolvedValue(summary());
  api.getRobotContacts.mockResolvedValue({ items: rows, total: rows.length, page: 1, pageSize: 20 });
  api.previewRobotSelection.mockResolvedValue(preview());
  api.executeRobotSelection.mockResolvedValue({ runId: 'new-run', taskId: 'robot.email.first', status: 'running' });
  api.initializeRobot.mockResolvedValue({ imported: 2 });
  api.reconcileRobotAttempt.mockResolvedValue({ state: 'confirmed' });
});
afterEach(() => { jest.useRealTimers(); Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' }); });

test('local page reads real per-scenario rows, distinguishes legacy state and requires no connection fields', async () => {
  renderPage(); await ready();
  expect(api.getRobotContacts).toHaveBeenCalledWith({ scenarioId: scenario.id, state: '', keyword: '', page: 1, pageSize: 20 }, {});
  expect(screen.getByLabelText('Gmail 首轮邮件统计')).toHaveTextContent(/历史保护\s*1/);
  expect(screen.getByText('历史：首轮已处理')).toBeInTheDocument();
  expect(screen.getByText('历史处理标记不代表邮件送达或客户回复。')).toBeInTheDocument();
  expect(screen.queryByLabelText(/数据库/)).not.toBeInTheDocument();
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
});

test('unavailable database displays error rather than zero contacts and allows explicit initialization', async () => {
  api.getRobotSummary.mockRejectedValue(new Error('当前数据库连接失败'));
  renderPage();
  expect(await screen.findByText('进度数据库暂不可用')).toBeInTheDocument();
  expect(screen.getByText(/未读取成功，不代表名单为零/)).toBeInTheDocument();
  expect(screen.queryByLabelText('名单分页')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '初始化并导入已有名单' }));
  expect(screen.getByText('使用当前环境的数据库配置，无需填写连接参数。')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '确认保存' })).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: '我已了解影响，确认保存本次操作' }));
  fireEvent.click(screen.getByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(api.initializeRobot).toHaveBeenCalledWith({}));
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
});

test('filters page on server, clears selections and ignores late old contact requests', async () => {
  let finishOld;
  api.getRobotContacts.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; })).mockResolvedValue({ items: [{ ...rows[0], name: 'New Match' }], total: 1 });
  renderPage();
  await waitFor(() => expect(api.getRobotContacts).toHaveBeenCalledTimes(1));
  fireEvent.change(screen.getByRole('textbox', { name: '账号、邮箱或公司' }), { target: { value: 'New Match' } });
  fireEvent.click(screen.getByRole('button', { name: '搜索名单' }));
  expect(await screen.findByRole('button', { name: 'New Match' })).toBeInTheDocument();
  await act(async () => finishOld({ items: rows, total: 2 }));
  expect(screen.queryByRole('button', { name: 'Alice' })).not.toBeInTheDocument();
  expect(api.getRobotContacts.mock.calls[1][0]).toMatchObject({ keyword: 'New Match', page: 1 });
});

test('Android scene and email round filters do not combine counts across channels', async () => {
  renderPage(); await ready();
  await selectOption('平台', 'TikTok Android');
  await waitFor(() => expect(api.getRobotContacts).toHaveBeenLastCalledWith(expect.objectContaining({ scenarioId: android.id }), {}));
  expect(screen.getByLabelText('TikTok Android 关注统计')).toBeInTheDocument();
  await selectOption('邮件轮次', '第 2 轮');
  expect(screen.getByText('当前筛选下没有业务场景，请调整平台或邮件轮次。')).toBeInTheDocument();
});

test('selected start is previewed and requires acknowledgement before execution', async () => {
  const onRunStarted = jest.fn();
  api.previewRobotSelection.mockResolvedValue(preview({ skippedCount: 1, uncertainCount: 2 }));
  renderPage({ onRunStarted }); await ready(); selectAlice();
  fireEvent.click(screen.getByRole('button', { name: '预览启动所选' }));
  await waitFor(() => expect(api.previewRobotSelection).toHaveBeenCalledWith({ scenarioId: scenario.id, mode: 'start', contactIds: ['contact-1'] }, {}));
  const dialog = await screen.findByRole('dialog');
  expect(await within(dialog).findByText('保护 / 跳过')).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: /确认执行本次范围/ })).toBeDisabled();
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
  acknowledge();
  await waitFor(() => expect(within(dialog).getByRole('button', { name: /确认执行本次范围/ })).toBeEnabled());
  fireEvent.click(within(dialog).getByRole('button', { name: /确认执行本次范围/ }));
  await waitFor(() => expect(api.executeRobotSelection).toHaveBeenCalledWith('preview-1', {}));
  await waitFor(() => expect(onRunStarted).toHaveBeenCalledWith(expect.objectContaining({ runId: 'new-run' })));
});

test('retry preview uses selected ids; zero eligible items cannot execute', async () => {
  api.previewRobotSelection.mockResolvedValue(preview({ mode: 'retry', eligibleCount: 0, skippedCount: 1, uncertainCount: 1 }));
  renderPage(); await ready(); selectAlice();
  fireEvent.click(screen.getByRole('button', { name: '预览重试所选' }));
  await waitFor(() => expect(api.previewRobotSelection).toHaveBeenCalledWith(expect.objectContaining({ mode: 'retry', contactIds: ['contact-1'] }), {}));
  await screen.findByText('保护 / 跳过'); acknowledge();
  expect(screen.getByRole('button', { name: /确认执行本次范围/ })).toBeDisabled();
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
});

test('continue inherits old run rather than current selection and displays finite run range', async () => {
  api.getRobotSummary.mockResolvedValue(summary({ runs: [{ id: 'old-run', scenarioId: android.id, taskId: 'robot.tools.android', status: 'stopped', planned: 4, checked: 2, processed: 2, submitted: 1, skipped: 1, failed: 0, uncertain: 0, limit: 20 }] }));
  renderPage(); await ready(); selectAlice();
  expect(screen.getByText('本次检查 50%')).toBeInTheDocument();
  expect(screen.getByText('原提交上限 20')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: '预览继续任务' }));
  await waitFor(() => expect(api.previewRobotSelection).toHaveBeenCalledWith({ scenarioId: android.id, mode: 'continue', runId: 'old-run' }, {}));
  expect(api.previewRobotSelection.mock.calls[0][0]).not.toHaveProperty('contactIds');
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
});

test('contact drawer shows content as text, legacy provenance and audited uncertain reconciliation', async () => {
  api.getRobotContact.mockResolvedValue({ contact: { ...rows[0], state: 'uncertain' }, legacySources: [{ filename: 'email/Name.js' }], currentTemplate: { subject: 'Current template only' }, attempts: [{ id: 'attempt-1', state: 'uncertain', content: { body: '<script>not executed</script>', scheduledAt: '2026-11-01T01:00:00Z' }, reason: '提交后超时' }], events: [{ id: 'event-1', type: 'submitting', note: '已记录提交意图' }] });
  renderPage(); await ready(); fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
  const drawer = await screen.findByRole('dialog');
  expect(await within(drawer).findByText(/Current template only/)).toBeInTheDocument();
  expect(within(drawer).getByText(/<script>not executed<\/script>/)).toBeInTheDocument();
  expect(drawer.querySelector('script')).toBeNull();
  expect(within(drawer).getByText('已记录提交意图')).toBeInTheDocument();
  fireEvent.click(within(drawer).getByRole('button', { name: '记录人工核对结果' }));
  const modal = screen.getByRole('dialog', { name: '记录人工核对结果' });
  fireEvent.click(within(modal).getByRole('checkbox'));
  expect(within(modal).getByRole('button', { name: '确认保存' })).toBeDisabled();
  fireEvent.change(within(modal).getByRole('textbox', { name: '核对依据（必填）' }), { target: { value: '已核对平台预约记录' } });
  fireEvent.click(within(modal).getByRole('button', { name: '确认保存' }));
  await waitFor(() => expect(api.reconcileRobotAttempt).toHaveBeenCalledWith({ attemptId: 'attempt-1', result: 'confirmed', note: '已核对平台预约记录' }, {}));
});

test('production reads and writes use the same memory-only token; clearing it hides customer data', async () => {
  renderPage({ environment: 'production', productionControlConfigured: true });
  expect(api.getRobotSummary).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('生产客户明细控制令牌'), { target: { value: 'test-token' } });
  fireEvent.click(screen.getByRole('button', { name: '读取生产明细' }));
  await ready();
  expect(api.getRobotSummary).toHaveBeenCalledWith({}, { token: 'test-token', confirmed: true });
  expect(api.getRobotContacts).toHaveBeenCalledWith(expect.any(Object), { token: 'test-token', confirmed: true });
  selectAlice(); fireEvent.click(screen.getByRole('button', { name: '预览启动所选' }));
  await waitFor(() => expect(api.previewRobotSelection).toHaveBeenCalledWith(expect.any(Object), { token: 'test-token', confirmed: true }));
  await screen.findByText('保护 / 跳过');
  fireEvent.click(screen.getByRole('button', { name: /取\s*消/ }));
  fireEvent.click(screen.getByRole('button', { name: '清除令牌' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Alice' })).not.toBeInTheDocument());
  expect(window.localStorage.getItem('TASK_CONTROL_TOKEN')).toBeNull();
  expect(window.sessionStorage.getItem('TASK_CONTROL_TOKEN')).toBeNull();
});

test('clearing token invalidates pending private requests and unmount pauses all polling', async () => {
  let resolvePrivate;
  api.getRobotSummary.mockImplementation(() => new Promise(resolve => { resolvePrivate = resolve; }));
  const view = renderPage({ environment: 'production', productionControlConfigured: true });
  fireEvent.change(screen.getByLabelText('生产客户明细控制令牌'), { target: { value: 'test-token' } });
  fireEvent.click(screen.getByRole('button', { name: '读取生产明细' }));
  await waitFor(() => expect(api.getRobotSummary).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole('button', { name: '清除令牌' }));
  await act(async () => resolvePrivate(summary()));
  expect(screen.queryByLabelText('Gmail 首轮邮件统计')).not.toBeInTheDocument();
  expect(api.getRobotContacts).not.toHaveBeenCalled();
  view.unmount();
});

test('active runtime polls only while visible and never after unmount', async () => {
  jest.useFakeTimers();
  api.getRobotSummary.mockResolvedValue(summary({ runs: [{ id: 'running', scenarioId: scenario.id, status: 'running', planned: 2, processed: 0 }] }));
  const view = renderPage(); await ready();
  const calls = api.getRobotSummary.mock.calls.length;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => { jest.advanceTimersByTime(12000); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(calls);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(api.getRobotSummary.mock.calls.length).toBe(calls + 1);
  view.unmount();
  await act(async () => { jest.advanceTimersByTime(12000); });
  expect(api.getRobotSummary.mock.calls.length).toBe(calls + 1);
});

test('API adds production token on GET as well as confirmed POST, with safe query encoding', async () => {
  const actual = jest.requireActual('./API/robot');
  const oldFetch = global.fetch;
  global.fetch = jest.fn().mockResolvedValue({ ok: true, json: async () => ({ ready: true }) });
  try {
    await actual.getRobotContacts({ keyword: 'a & b', page: 2, scenarioId: scenario.id }, { token: 'secret-test' });
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('keyword=a+%26+b'), expect.objectContaining({ headers: { 'X-Task-Control-Token': 'secret-test' } }));
    await actual.executeRobotSelection('preview-test', { token: 'secret-test', confirmed: true });
    expect(global.fetch).toHaveBeenLastCalledWith(expect.stringContaining('/robot/execute'), expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ 'X-Task-Control-Token': 'secret-test', 'X-Task-Confirmed': 'true' }), body: JSON.stringify({ previewId: 'preview-test', acknowledged: true }) }));
  } finally { global.fetch = oldFetch; }
});

test('mobile cards keep item selection and private detail accessible', async () => {
  const originalMedia = window.matchMedia;
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: query => ({ matches: query === '(max-width: 767px)', media: query, addEventListener: jest.fn(), removeEventListener: jest.fn(), addListener: jest.fn(), removeListener: jest.fn() }) });
  try {
    const view = renderPage(); await ready();
    expect(screen.getByRole('list', { name: '客户名单列表' })).toBeInTheDocument();
    selectAlice();
    expect(screen.getByText('已选 1 条')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '预览重试所选' })).toBeEnabled();
    expect(screen.getByLabelText('名单分页')).toBeInTheDocument();
    view.unmount();
  } finally { Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMedia }); }
});

test('runtime drawer displays per-contact rows, actual content and events without rendering JSON-only history', async () => {
  api.getRobotSummary.mockResolvedValue(summary({ runs: [{ id: 'history-run', scenarioId: scenario.id, status: 'completed', planned: 1, checked: 1, processed: 0, submitted: 1 }] }));
  api.getRobotRun.mockResolvedValue({ id: 'history-run', scenarioId: scenario.id, status: 'completed', planned: 1, checked: 1, processed: 0, submitted: 1, items: [{ id: rows[0].id, name: 'Alice', role: 'seed' }], attempts: [{ id: 'past-attempt', contactId: rows[0].id, kind: 'action', state: 'confirmed', content: { subject: '实际标题', body: '实际邮件正文', attachmentNames: ['catalog.pdf'], scheduleTime: '09:00' } }], events: [{ id: '1', type: 'attempt_confirmed', payload: { state: 'confirmed', note: '平台出现预约确认' } }] });
  renderPage(); await ready();
  fireEvent.click(screen.getByRole('button', { name: '查看运行明细' }));
  const drawer = await screen.findByRole('dialog');
  expect(await within(drawer).findByText('实际邮件正文')).toBeInTheDocument();
  expect(within(drawer).getByText('邮件标题')).toBeInTheDocument();
  expect(within(drawer).getByText('实际标题')).toBeInTheDocument();
  expect(within(drawer).getByText('预约时间')).toBeInTheDocument();
  expect(within(drawer).getByText(/catalog.pdf/)).toBeInTheDocument();
  expect(within(drawer).getByText('已确认平台提交')).toBeInTheDocument();
  expect(within(drawer).getByRole('button', { name: 'Alice' })).toBeInTheDocument();
  expect(api.executeRobotSelection).not.toHaveBeenCalled();
});

test('a failed refresh marks cached counts stale and disables launching selected customers', async () => {
  renderPage(); await ready(); selectAlice();
  expect(screen.getByRole('button', { name: '预览启动所选' })).toBeEnabled();
  api.getRobotSummary.mockRejectedValueOnce(new Error('数据库暂时断线'));
  fireEvent.click(screen.getByRole('button', { name: '刷新进度' }));
  expect(await screen.findByText('进度数据库暂不可用')).toBeInTheDocument();
  expect(screen.getByText(/当前保留上次读取结果，不能据此启动任务/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: '预览启动所选' })).toBeDisabled();
  expect(api.previewRobotSelection).not.toHaveBeenCalled();
});

test('slow polling coalesces each resource and schedules again only after all responses settle', async () => {
  jest.useFakeTimers();
  const running = summary({ runs: [{ id: 'slow-run', scenarioId: scenario.id, status: 'running', planned: 2, checked: 0 }] });
  let finishSummary;
  let finishContacts;
  let finishDetail;
  api.getRobotSummary.mockResolvedValue(running).mockResolvedValueOnce(running).mockImplementationOnce(() => new Promise(resolve => { finishSummary = resolve; }));
  api.getRobotContacts.mockResolvedValue({ items: rows, total: 2 }).mockResolvedValueOnce({ items: rows, total: 2 }).mockImplementationOnce(() => new Promise(resolve => { finishContacts = resolve; }));
  api.getRobotContact.mockResolvedValue({ contact: rows[0], legacySources: [], attempts: [], events: [] }).mockImplementationOnce(() => new Promise(resolve => { finishDetail = resolve; }));
  const view = renderPage(); await ready();
  fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
  await waitFor(() => expect(api.getRobotContact).toHaveBeenCalledTimes(1));
  await act(async () => { jest.advanceTimersByTime(4000); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(2);
  expect(api.getRobotContacts).toHaveBeenCalledTimes(2);
  expect(api.getRobotContact).toHaveBeenCalledTimes(1);
  await act(async () => { jest.advanceTimersByTime(12000); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(2);
  expect(api.getRobotContacts).toHaveBeenCalledTimes(2);
  expect(api.getRobotContact).toHaveBeenCalledTimes(1);
  await act(async () => {
    finishSummary({ ...running, scenarios: [{ ...scenario, total: 73 }, android] });
    finishContacts({ items: [{ ...rows[0], name: 'Slow Result' }], total: 1 });
    finishDetail({ contact: rows[0], legacySources: [], currentTemplate: { body: '延迟明细正常落地' }, attempts: [], events: [] });
  });
  expect(screen.getByRole('button', { name: 'Slow Result' })).toBeInTheDocument();
  expect(screen.getByLabelText('Gmail 首轮邮件统计')).toHaveTextContent('名单总量73');
  expect(screen.getByText('延迟明细正常落地')).toBeInTheDocument();
  await act(async () => { jest.advanceTimersByTime(3999); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(2);
  await act(async () => { jest.advanceTimersByTime(1); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(3);
  expect(api.getRobotContacts).toHaveBeenCalledTimes(3);
  expect(api.getRobotContact).toHaveBeenCalledTimes(2);
  view.unmount();
  await act(async () => { jest.advanceTimersByTime(12000); });
  expect(api.getRobotSummary).toHaveBeenCalledTimes(3);
});

test('hidden in-flight responses stay hidden and visibility refresh starts a fresh read', async () => {
  let finishHidden;
  api.getRobotSummary.mockImplementationOnce(() => new Promise(resolve => { finishHidden = resolve; })).mockResolvedValue(summary());
  const view = renderPage();
  await waitFor(() => expect(api.getRobotSummary).toHaveBeenCalledTimes(1));
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  act(() => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => finishHidden(summary()));
  expect(screen.queryByLabelText('Gmail 首轮邮件统计')).not.toBeInTheDocument();
  expect(api.getRobotContacts).not.toHaveBeenCalled();
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await ready();
  expect(api.getRobotSummary).toHaveBeenCalledTimes(2);
  view.unmount();
});

test('legacy provenance uses contextual labels, translated events and recursive fields with one-based record order', async () => {
  api.getRobotContact.mockResolvedValue({ contact: { ...rows[0], legacyFlags: { hasUsed: true } }, legacySources: [{ file: 'email/emailLists.js', row: 0, record: { name: 'Alice', role: 'seed', identityConflict: false, hasUsed: true, details: { country: 'Country X' } } }], attempts: [], events: [{ id: 'import-1', type: 'legacy_imported', payload: { role: 'seed', identityConflict: false } }] });
  renderPage(); await ready();
  expect(screen.getByText('历史：首轮已处理')).toBeInTheDocument();
  expect(screen.queryByText(/历史：旧：/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Alice' }));
  const drawer = await screen.findByRole('dialog');
  expect(await within(drawer).findByText('Country X')).toBeInTheDocument();
  expect(within(drawer).getByText('已导入历史名单')).toBeInTheDocument();
  expect(within(drawer).getByText('原名单序号').nextElementSibling).toHaveTextContent('1');
  expect(within(drawer).getAllByText('主名单').length).toBeGreaterThan(0);
  expect(within(drawer).getAllByText('身份信息冲突').length).toBeGreaterThan(0);
  expect(within(drawer).queryByText('legacy_imported')).not.toBeInTheDocument();
  expect(within(drawer).queryByText('identityConflict')).not.toBeInTheDocument();
  expect([...drawer.querySelectorAll('pre')].some(element => /"name"\s*:/.test(element.textContent))).toBe(false);
  expect(within(drawer).getAllByText('首轮已处理').length).toBeGreaterThan(0);
});
