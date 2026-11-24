import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Checkbox, Descriptions, Drawer, Empty, Input, Modal, Pagination, Progress, Select, Space, Spin, Tag, Timeline, Tooltip, Typography } from 'antd';
import { CheckCircleOutlined, QuestionCircleOutlined, ReloadOutlined } from '@ant-design/icons';
import ResponsiveTable from './ResponsiveTable';
import { executeRobotSelection, getRobotContact, getRobotContacts, getRobotRun, getRobotSummary, initializeRobot, previewRobotSelection, reconcileRobotAttempt } from './API/robot';
import './RobotProgress.css';

const { Text } = Typography;
const ACTIVE = ['pending', 'running', 'stopping'];
const EMPTY_SCENARIOS = [];
const STATES = {
  pending: ['待处理', 'default'], preparing: ['准备中', 'processing'], submitting: ['正在提交', 'processing'],
  confirmed: ['已确认提交', 'success'], processed: ['种子已处理', 'blue'], skipped: ['已跳过', 'default'],
  failed: ['失败 · 可核查重试', 'error'], uncertain: ['结果待核对', 'warning'], legacy: ['历史保护', 'gold'],
  legacy_processed: ['历史保护', 'gold'], running: ['运行中', 'processing'], stopping: ['终止中', 'warning'],
  completed: ['本次流程结束', 'success'], succeeded: ['本次流程结束', 'success'], cancelled: ['已取消', 'default'],
  success: ['本次流程结束', 'success'], stopped: ['已终止', 'default'], interrupted: ['已中断', 'warning'], start_failed: ['启动失败', 'error'],
};
const PLATFORMS = { email: 'Gmail 邮件', facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', android: 'TikTok Android' };
const STATE_OPTIONS = ['pending', 'preparing', 'submitting', 'confirmed', 'processed', 'skipped', 'failed', 'uncertain', 'legacy_processed'].map(value => ({ value, label: STATES[value][0] }));
const date = value => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未知';
const count = value => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN') : '—';
const ROLES = { seed: '来源种子', target: '关联目标', auxiliary: '辅助名单', blacklist: '排除名单', primary: '主名单' };
const FIELD_LABELS = { subject: '邮件标题', body: '正文', recipient: '收件人 / 对方账号', round: '邮件轮次', attachmentNames: '附件名称', attachmentNameKnown: '已核实附件名称', reply: '沿会话回复', scheduleDate: '预约日期', scheduleTime: '预约时间', scheduleTimezone: '预约时区', scheduledAt: '预约时间', profileUrl: '平台档案', platformId: '平台账号 ID', label: '说明', note: '核对说明', reason: '原因', filename: '来源文件', file: '来源文件', hash: '文件哈希', fileHash: '文件哈希', rowIndex: '原名单序号', row: '原名单序号', record: '原始名单记录', listKey: '名单来源', id: '记录 ID', importedAt: '导入时间', source: '来源', payload: '记录详情', hasUsed: '已处理', hasUsed2: '第二轮已处理', hasUsed3: '第三轮已处理', hasChated: '已私信', hasBlocked: '已屏蔽', notFoundName: '未找到账号', state: '状态', previousState: '此前状态', result: '核对结论', manualReview: '人工核对', kind: '操作类型', parentId: '关联种子尝试', runId: '运行 ID', attemptId: '尝试 ID', contactId: '联系人 ID', evidence: '确认凭据', name: '姓名 / 账号', email: '邮箱', company: '公司', country: '国家', href: '平台主页', uniqueId: '平台唯一账号名', role: '名单类型', identityConflict: '身份信息冲突', version: '记录版本', rows: '导入记录数', sendFailTip: '旧私信失败提示', followers: '粉丝数', following: '关注数', details: '资料详情', status: '运行状态', mode: '操作方式', parentRunId: '原运行 ID', submissionLimit: '提交上限', planned: '本次范围', previewId: '范围预览 ID', selected: '所选数量', eligible: '可执行数量' };
const SOURCES = { email: '邮件主名单', facebook: 'Facebook 主名单', instagram: 'Instagram 主名单', tiktok: 'TikTok Web 主名单', 'tiktok-android': 'TikTok Android 主名单' };
const roleLabel = (role, actionType) => role === 'seed' && actionType !== 'expand' ? '主名单' : ROLES[role] || role || '未知';
const EVENTS = { legacy_imported: '已导入历史名单', legacy_merged: '已合并历史名单', list_imported: '已导入名单文件', contact_added: '已新增名单记录', contact_updated: '已更新名单记录', identity_conflict: '发现身份信息冲突', selection_previewed: '已预览固定范围', selection_consumed: '已确认执行范围', run_started: '本次运行开始', run_finished: '本次运行结束', attempt_preparing: '开始准备本条操作', attempt_submitting: '已记录提交意图', attempt_confirmed: '已确认平台提交', attempt_processed: '来源种子处理结束', attempt_skipped: '已跳过保护项', attempt_failed: '本次操作失败', attempt_uncertain: '提交结果待核对', attempt_reconciled: '已记录人工核对结果' };
const knownContent = content => content && (typeof content !== 'object' || Object.keys(content).length > 0);
const safeUrl = value => {
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) ? url.href : ''; } catch (_) { return ''; }
};
const visible = () => document.visibilityState !== 'hidden';
const identifier = row => row.name || row.email || row.profileUrl || `记录 ${row.id}`;
function State({ value }) { const [label, color] = STATES[value] || [value || '未知', 'default']; return <Tag color={color}>{label}</Tag>; }
function Help({ title }) { return <Tooltip title={title}><QuestionCircleOutlined tabIndex={0} aria-label={title} /></Tooltip>; }
function legacyLabel(key, scenario) {
  if (key === 'hasUsed') return scenario?.platform === 'email' ? '首轮已处理' : scenario?.actionType === 'expand' ? '来源种子已处理' : '关系遍历已处理';
  return FIELD_LABELS[key] || key;
}
function Content({ value, empty = '无历史内容记录；旧标记不能还原当时发送的正文。', scenario, field }) {
  if (value == null || value === '' || (typeof value === 'object' && !Object.keys(value).length)) return <Text type="secondary">{empty}</Text>;
  if (Array.isArray(value)) return value.every(item => item == null || typeof item !== 'object')
    ? <pre>{value.map(item => String(item ?? '未知')).join('、')}</pre>
    : <div>{value.map((item, index) => <Content key={index} value={item} scenario={scenario} />)}</div>;
  if (typeof value === 'object') return <dl className="robot-progress-content">{Object.entries(value).map(([key, item]) => <div key={key}><dt>{legacyLabel(key, scenario)}</dt><dd><Content value={item} scenario={scenario} field={key} empty="未知" /></dd></div>)}</dl>;
  if (field === 'state' || field === 'previousState' || field === 'status') return <State value={value} />;
  let text = value;
  if (typeof value === 'boolean') text = value ? '是' : '否';
  else if (field === 'role') text = roleLabel(value, scenario?.actionType);
  else if (field === 'kind') text = ({ seed: '种子处理', target: '关联目标动作', action: '客户动作' })[value] || value;
  else if (field === 'mode') text = ({ start: '启动', retry: '重试', continue: '继续' })[value] || value;
  else if (field === 'result') text = ({ confirmed: '已核实：平台已提交', not_submitted: '已核实：平台未提交' })[value] || value;
  else if (field === 'listKey') text = SOURCES[value] || value;
  else if (field === 'row' || field === 'rowIndex') text = Number.isSafeInteger(Number(value)) ? String(Number(value) + 1) : value;
  else if (value === 'browser-local') text = '浏览器所在时区（原任务设置）';
  return <pre>{String(text)}</pre>;
}

// Requests with the same scope share one promise. A changed filter/token scope
// starts immediately; its response still uses request IDs to reject old results.
function singleFlight(ref, scope, work) {
  if (ref.current?.scope === scope) return ref.current.promise;
  const flight = { scope };
  ref.current = flight;
  flight.promise = work().finally(() => { if (ref.current === flight) ref.current = null; });
  return flight.promise;
}


function Attempts({ items, busy, onReconcile }) {
  return items?.length ? items.map(attempt => <div className="robot-progress-attempt" key={attempt.id}>
    <Space wrap><State value={attempt.state} /><Text type="secondary">{date(attempt.startedAt)}</Text></Space>
    <div className="robot-progress-note">尝试 {attempt.id} · {attempt.kind === 'seed' ? '种子处理' : '目标动作'} · 完成 {date(attempt.finishedAt)}</div>
    {attempt.contactId && <div className="robot-progress-note">联系人 {attempt.contactId}</div>}
    {attempt.reason && <p>{attempt.reason}</p>}<Content value={attempt.content} /><Content value={attempt.evidence} empty="尚无提交确认凭据。" />
    {attempt.state === 'uncertain' && <Button icon={<CheckCircleOutlined aria-hidden="true" />} disabled={busy} onClick={() => onReconcile(attempt)}>记录人工核对结果</Button>}
  </div>) : <Text type="secondary">无本系统尝试记录。历史标记不会补造发送时间、正文或结果。</Text>;
}
function Events({ items, scenario }) {
  return items?.length ? <Timeline>{items.map((event, index) => <Timeline.Item key={event.id || index}>
    <Text strong>{event.label || EVENTS[event.type] || STATES[event.state]?.[0] || event.type || '操作记录'}</Text>
    <div className="robot-progress-note">{date(event.at || event.createdAt)}</div>
    {(event.reason || event.note) && <p>{event.reason || event.note}</p>}
    {knownContent(event.data || event.payload) && <Content value={event.data || event.payload} scenario={scenario} />}
  </Timeline.Item>)}</Timeline> : <Text type="secondary">暂无操作事件。</Text>;
}

function RobotProgress({ environment = 'unknown', robotReadTokenConfigured = false, readTokenRequired = true, onRunStarted }) {
  const production = environment === 'production';
  const [tokenDraft, setTokenDraft] = useState('');
  const [token, setToken] = useState('');
  const [summary, setSummary] = useState(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState('');
  const [platform, setPlatform] = useState('all');
  const [round, setRound] = useState('all');
  const [scenarioId, setScenarioId] = useState('');
  const [state, setState] = useState('');
  const [keywordDraft, setKeywordDraft] = useState('');
  const [keyword, setKeyword] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [contacts, setContacts] = useState(null);
  const [contactsLoading, setContactsLoading] = useState(false);
  const [contactsError, setContactsError] = useState('');
  const [selected, setSelected] = useState([]);
  const [drawer, setDrawer] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [action, setAction] = useState(null);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [reconcileResult, setReconcileResult] = useState('confirmed');
  const [reconcileNote, setReconcileNote] = useState('');
  const mounted = useRef(false);
  const summaryRequest = useRef(0);
  const contactsRequest = useRef(0);
  const detailRequest = useRef(0);
  const actionRequest = useRef(0);
  const actionBusy = useRef(false);
  const summaryFlight = useRef(null);
  const contactsFlight = useRef(null);
  const detailFlight = useRef(null);
  const refreshCurrent = useRef(null);
  const readNeedsToken = production && readTokenRequired !== false;
  const readable = ['local', 'production'].includes(environment) && (!readNeedsToken || (robotReadTokenConfigured && Boolean(token)));
  const readToken = readNeedsToken ? token : '';
  const readControl = useMemo(() => readNeedsToken ? { token: readToken } : {}, [readNeedsToken, readToken]);
  const filters = useMemo(() => ({ scenarioId, state, keyword, page, pageSize }), [scenarioId, state, keyword, page, pageSize]);
  const ready = summary?.ready === true;
  const readScope = useMemo(() => ({ environment, readControl, readable }), [environment, readControl, readable]);
  const contactsScope = useMemo(() => ({ readScope, filters, ready }), [readScope, filters, ready]);
  const detailScope = useMemo(() => ({ readScope, drawer }), [readScope, drawer]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      summaryRequest.current += 1; contactsRequest.current += 1; detailRequest.current += 1; actionRequest.current += 1;
    };
  }, []);
  useEffect(() => {
    setToken(''); setTokenDraft(''); setSummary(null); setContacts(null); setSelected([]); setDrawer(null); setAction(null);
    summaryRequest.current += 1; contactsRequest.current += 1; detailRequest.current += 1; actionRequest.current += 1;
  }, [environment, readTokenRequired]);

  const loadSummary = useCallback(() => {
    if (!readable || !mounted.current || !visible()) return Promise.resolve();
    return singleFlight(summaryFlight, readScope, async () => {
      const request = ++summaryRequest.current;
      setSummaryLoading(true);
      try {
        const result = await getRobotSummary({}, readControl);
        if (!mounted.current || request !== summaryRequest.current || !visible()) return;
        setSummary(result); setSummaryError('');
      } catch (error) {
        if (mounted.current && request === summaryRequest.current && visible()) setSummaryError(error.message || '无法读取客户开发数据库。');
      } finally {
        if (mounted.current && request === summaryRequest.current) setSummaryLoading(false);
      }
    });
  }, [readable, readControl, readScope]);
  const loadContacts = useCallback(() => {
    if (!readable || !ready || !scenarioId || !mounted.current || !visible()) return Promise.resolve();
    return singleFlight(contactsFlight, contactsScope, async () => {
      const request = ++contactsRequest.current;
      setContactsLoading(true);
      try {
        const result = await getRobotContacts(filters, readControl);
        if (!mounted.current || request !== contactsRequest.current || !visible()) return;
        setContacts(result); setContactsError('');
      } catch (error) {
        if (mounted.current && request === contactsRequest.current && visible()) setContactsError(error.message || '名单读取失败。');
      } finally {
        if (mounted.current && request === contactsRequest.current) setContactsLoading(false);
      }
    });
  }, [readable, ready, scenarioId, filters, readControl, contactsScope]);
  const loadDetail = useCallback(() => {
    if (!readable || !drawer || !mounted.current || !visible()) return Promise.resolve();
    return singleFlight(detailFlight, detailScope, async () => {
      const request = ++detailRequest.current;
      setDetailLoading(true);
      try {
        const result = drawer.type === 'run' ? await getRobotRun(drawer.id, readControl) : await getRobotContact(drawer.id, drawer.scenarioId, readControl);
        if (!mounted.current || request !== detailRequest.current || !visible()) return;
        setDetail(result); setDetailError('');
      } catch (error) {
        if (mounted.current && request === detailRequest.current && visible()) setDetailError(error.message || '明细读取失败。');
      } finally {
        if (mounted.current && request === detailRequest.current) setDetailLoading(false);
      }
    });
  }, [readable, drawer, readControl, detailScope]);
  useEffect(() => { loadSummary(); return () => { summaryRequest.current += 1; }; }, [loadSummary]);
  useEffect(() => {
    contactsRequest.current += 1; setContacts(null); setSelected([]);
    loadContacts();
    return () => { contactsRequest.current += 1; };
  }, [loadContacts]);
  useEffect(() => { loadDetail(); return () => { detailRequest.current += 1; }; }, [loadDetail]);
  const hasRunning = (summary?.runs || []).some(run => ACTIVE.includes(run.status)) || (summary?.scenarios || []).some(item => Number(item.running) > 0);
  useEffect(() => {
    let disposed = false;
    let timer;
    let refreshing;
    const schedule = () => {
      window.clearTimeout(timer);
      if (!disposed && readable && hasRunning && visible()) timer = window.setTimeout(poll, 4000);
    };
    const poll = () => {
      if (disposed || !readable || !visible()) return Promise.resolve();
      if (refreshing) return refreshing;
      refreshing = Promise.allSettled([loadSummary(), loadContacts(), ...(drawer ? [loadDetail()] : [])]).finally(() => {
        refreshing = null;
        schedule();
      });
      return refreshing;
    };
    const visibilityChange = () => {
      window.clearTimeout(timer);
      if (visible()) poll();
    };
    document.addEventListener('visibilitychange', visibilityChange);
    schedule();
    return () => { disposed = true; window.clearTimeout(timer); document.removeEventListener('visibilitychange', visibilityChange); };
  }, [readable, hasRunning, loadSummary, loadContacts, loadDetail, drawer]);

  const scenarios = summary?.scenarios || EMPTY_SCENARIOS;
  const options = useMemo(() => scenarios.filter(item => (platform === 'all' || item.platform === platform || (platform === 'android' && /android/i.test(`${item.id} ${item.channel}`))) && (round === 'all' || String(item.round) === round)), [scenarios, platform, round]);
  useEffect(() => {
    const next = options.some(item => item.id === scenarioId) ? scenarioId : options[0]?.id || '';
    if (next !== scenarioId) { setScenarioId(next); setPage(1); setSelected([]); }
  }, [options, scenarioId]);
  const scenario = scenarios.find(item => item.id === scenarioId);
  const resetPage = setter => value => { setter(value); setPage(1); setSelected([]); setAction(null); actionRequest.current += 1; };
  const changePlatform = value => { setRound('all'); resetPage(setPlatform)(value); };
  const refresh = () => { loadSummary(); loadContacts(); if (drawer) loadDetail(); };
  refreshCurrent.current = refresh;
  const refreshAfterMutation = async request => {
    // A read started before this mutation may contain its old snapshot. Drain it
    // before requesting the fresh view; do not stack a second request on it.
    await Promise.allSettled([summaryFlight.current?.promise, contactsFlight.current?.promise, detailFlight.current?.promise].filter(Boolean));
    if (mounted.current && request === actionRequest.current) refreshCurrent.current();
  };
  const openDrawer = value => { detailRequest.current += 1; setDetail(null); setDetailError(''); setDrawer(value); };
  const closeDrawer = () => { detailRequest.current += 1; setDrawer(null); setDetail(null); };
  const beginAction = value => {
    setAction(value); setActionError(''); setConfirmed(false);
    setReconcileResult('confirmed'); setReconcileNote('');
  };
  const preparePreview = async selection => {
    if (actionBusy.current || !readable || !ready || summaryError || contactsError) return;
    actionBusy.current = true; setBusy(true);
    const request = ++actionRequest.current;
    beginAction({ type: 'preview', loading: true, selection });
    try {
      const preview = await previewRobotSelection(selection);
      if (mounted.current && request === actionRequest.current) setAction({ type: 'preview', selection, preview });
    } catch (error) {
      if (mounted.current && request === actionRequest.current) { setAction({ type: 'preview', selection }); setActionError(error.message || '范围预览失败。'); }
    } finally { actionBusy.current = false; if (mounted.current) setBusy(false); }
  };
  const openPreview = (mode, run) => {
    if (actionBusy.current || !readable || !ready || summaryError || contactsError) return;
    const selection = { scenarioId: run?.scenarioId || scenarioId, mode, ...(mode === 'continue' ? { runId: run.id } : { contactIds: selected }) };
    return preparePreview(selection);
  };
  const performAction = async () => {
    if (!action || actionBusy.current || !readable || !confirmed) return;
    actionBusy.current = true; setBusy(true); setActionError('');
    const request = ++actionRequest.current;
    try {
      if (action.type === 'initialize') {
        await initializeRobot({});
        if (mounted.current && request === actionRequest.current) setNotice('数据库已初始化，现有名单导入已完成；再次初始化会保留已处理状态。');
      } else if (action.type === 'reconcile') {
        await reconcileRobotAttempt({ attemptId: action.attempt.id, result: reconcileResult, note: reconcileNote.trim() }, {});
        if (mounted.current && request === actionRequest.current) setNotice('核对结果已记录；标记为未提交的项目可重新预览重试。');
      } else {
        const run = await executeRobotSelection(action.preview.id, {});
        if (mounted.current && request === actionRequest.current) {
          if (onRunStarted) onRunStarted(run);
          setSelected([]);
          setNotice(['failed', 'start_failed'].includes(run.status) ? run.error || '任务启动失败，请查看运行日志。' : '任务已交给执行器；下方显示本次范围与逐条处理结果。');
        }
      }
      if (mounted.current && request === actionRequest.current) { setAction(null); setConfirmed(false); void refreshAfterMutation(request); }
    } catch (error) {
      if (mounted.current && request === actionRequest.current) { setActionError(error.message || '操作失败，请核对状态后重试。'); void refreshAfterMutation(request); }
    } finally { actionBusy.current = false; if (mounted.current) setBusy(false); }
  };
  const expired = action?.preview?.expiresAt && new Date(action.preview.expiresAt).getTime() <= Date.now();
  const actionDisabled = !confirmed || !readable || (action?.type === 'preview' && (!action.preview || !Number(action.preview.eligibleCount) || expired)) || (action?.type === 'reconcile' && !reconcileNote.trim());
  const columns = [
    { key: 'selection', title: '选择', width: 55, render: (_, row) => <Checkbox aria-label={`选择 ${identifier(row)}`} checked={selected.includes(row.id)} onChange={event => setSelected(current => event.target.checked ? [...new Set([...current, row.id])] : current.filter(id => id !== row.id))} /> },
    { key: 'name', title: '账号 / 邮箱', width: 220, render: (_, row) => <div className="robot-contact-name"><Button type="link" onClick={() => openDrawer({ type: 'contact', id: row.id, scenarioId })}>{identifier(row)}</Button>{row.email && row.email !== row.name && <span className="robot-contact-sub">{row.email}</span>}<span className="robot-contact-sub">{row.role ? roleLabel(row.role, scenario?.actionType) : (scenario?.actionType === 'expand' ? '种子 / 拓展对象' : '')}</span></div> },
    { key: 'company', title: '公司 / 国家', render: (_, row) => <>{row.company || '—'}<div className="robot-contact-sub">{row.country || '国家未知'}</div></> },
    { key: 'source', title: '名单来源', width: 155, render: (_, row) => SOURCES[row.listKey] || row.listKey || '详见原始来源' },
    { key: 'state', title: '此场景状态', width: 150, render: (_, row) => <><State value={row.state} />{row.legacyFlags && Object.entries(row.legacyFlags).filter(([, value]) => value === true || value === 1).length > 0 && <div className="robot-contact-sub">历史：{Object.entries(row.legacyFlags).filter(([, value]) => value === true || value === 1).map(([key]) => legacyLabel(key, scenario)).join('、')}</div>}</> },
    { key: 'lastActionAt', title: '最近操作', width: 175, render: (_, row) => date(row.lastActionAt) },
    { key: 'lastReason', title: '结果 / 原因', render: (_, row) => row.lastReason || '尚无本系统操作记录' },
  ];

  return <section className="robot-progress" aria-label="客户开发进度与名单">
    <div className="robot-progress-top"><div><h3>进度与名单</h3><Text type="secondary">从当前环境 MySQL 读取名单、具体内容和操作历史。</Text></div><Space wrap><Button icon={<ReloadOutlined aria-hidden="true" />} loading={summaryLoading || contactsLoading} disabled={!readable || busy} onClick={refresh}>刷新进度</Button><Button disabled={!readable || busy} onClick={() => beginAction({ type: 'initialize' })}>初始化并导入已有名单</Button></Space></div>
    <Alert type="info" showIcon message="历史处理标记不代表邮件送达或客户回复。" description="已确认项和历史保护项会跳过；提交结果不明的项需先核对。拓展统计区分种子处理与实际关注；达到本次上限不代表整个名单已完成。" />
    {!['local', 'production'].includes(environment) && <Alert type="warning" showIcon message="请先读取后端执行环境，再查看客户明细。" />}
    {readNeedsToken && <Card className="robot-progress-lock" size="small"><Space direction="vertical" style={{ width: '100%' }}><Text strong>生产客户明细需要读取令牌</Text><Text type="secondary">令牌只保留在本次页面内存，离开此标签即清除。</Text>{!robotReadTokenConfigured ? <Alert type="warning" showIcon message="后端未配置客户资料读取令牌，暂不能读取明细。" /> : <Space wrap><Input.Password aria-label="生产客户明细读取令牌" value={tokenDraft} autoComplete="new-password" onChange={event => setTokenDraft(event.target.value)} placeholder="客户资料读取令牌" /><Button disabled={!tokenDraft.trim() || busy} onClick={() => { summaryRequest.current += 1; contactsRequest.current += 1; detailRequest.current += 1; setSummary(null); setContacts(null); setDrawer(null); setAction(null); setToken(tokenDraft.trim()); setTokenDraft(''); }}>读取生产明细</Button>{token && <Button onClick={() => { setToken(''); setSummary(null); setContacts(null); setDrawer(null); setAction(null); }}>清除令牌</Button>}</Space>}</Space></Card>}
    {notice && <Alert type="success" showIcon message={notice} closable onClose={() => setNotice('')} />}
    {summaryError && <Alert type="error" showIcon message="进度数据库暂不可用" description={`${summaryError}${summary ? ' 当前保留上次读取结果，不能据此启动任务。' : ' 未读取成功，不代表名单为零。'}`} action={<Button onClick={loadSummary}>重试读取</Button>} />}
    {readable && summaryLoading && !summary && <Spin tip="正在读取数据库进度…"><div style={{ height: 100 }} /></Spin>}
    {readable && summary && !ready && <Alert type="warning" showIcon message="客户开发数据尚未就绪" description={summary.error || '点击“初始化并导入已有名单”，使用当前环境数据库创建表并导入现有名单，无需填写连接参数。'} />}
    {readable && ready && <>
      <div className={`robot-progress-filters${platform === 'email' ? ' has-round-filter' : ''}`}>
        <div className="robot-progress-field"><label htmlFor="robot-progress-platform">平台</label><Select id="robot-progress-platform" value={platform} onChange={changePlatform} options={[{ value: 'all', label: '全部平台' }, ...Object.entries(PLATFORMS).map(([value, label]) => ({ value, label }))]} /></div>
        <div className="robot-progress-field"><label htmlFor="robot-progress-scenario">业务场景 <Help title="邮件按三轮分别统计；TikTok Web 与 Android 独立记录，关注拓展中的种子处理不代表关注成功。" /></label><Select id="robot-progress-scenario" value={scenarioId || undefined} onChange={resetPage(setScenarioId)} placeholder="请选择场景" options={options.map(item => ({ value: item.id, label: item.label }))} /></div>
        {platform === 'email' && <div className="robot-progress-field"><label htmlFor="robot-progress-round">邮件轮次</label><Select id="robot-progress-round" value={round} onChange={resetPage(setRound)} options={[{ value: 'all', label: '全部轮次' }, ...[1, 2, 3].map(value => ({ value: String(value), label: `第 ${value} 轮` }))]} /></div>}
        <div className="robot-progress-field"><label htmlFor="robot-progress-state">处理状态</label><Select id="robot-progress-state" value={state} onChange={resetPage(setState)} options={[{ value: '', label: '全部状态' }, ...STATE_OPTIONS]} /></div>
        <div className="robot-progress-field"><label htmlFor="robot-progress-keyword">账号、邮箱或公司</label><Input.Search id="robot-progress-keyword" maxLength={200} allowClear value={keywordDraft} placeholder="输入关键词后搜索" onChange={event => setKeywordDraft(event.target.value)} onSearch={value => { setKeyword(value.trim()); setPage(1); }} enterButton="搜索名单" /></div>
      </div>
      {scenario ? <div className="robot-progress-metrics" aria-label={`${scenario.label}统计`}>
        {[['名单总量', scenario.total], ['待处理', scenario.pending], [scenario.actionType === 'expand' ? '已确认关注' : '已确认提交', scenario.confirmed], ['历史保护', scenario.legacyProcessed], ['失败', scenario.failed], ['结果待核对', scenario.uncertain], ['已跳过', scenario.skipped], ['处理中', scenario.running], ...(scenario.actionType === 'expand' ? [['种子已处理', scenario.processed]] : [])].map(([label, value]) => <div className={`robot-progress-metric${label === '结果待核对' ? ' is-warning' : ''}`} key={label}><span>{label}{label === '历史保护' && <> <Help title="从原名单导入的已处理标记。保守阻止重复执行，不代表本系统已验证实际送达或关注。" /></>}</span><strong>{count(value)}</strong></div>)}
      </div> : <Empty description="当前筛选下没有业务场景，请调整平台或邮件轮次。" />}
      {scenario?.actionType === 'expand' && <p className="robot-progress-note">来源种子 {count(scenario.seedTotal)} · 已发现关联目标 {count(scenario.targetTotal)} · 候选总量随遍历新增，不能用种子完成率推断关注完成率。</p>}
      <Card className="robot-progress-list" bordered={false}>
        <div className="robot-progress-section-title"><div><h3>{scenario?.label || '客户名单'}</h3><Text type="secondary">{contacts ? `共 ${count(contacts.total)} 条` : '正在读取名单'} · 仅操作勾选的记录，先预览范围再执行</Text></div></div>
        {contactsError && <Alert className="robot-alert" type="error" showIcon message="名单读取失败" description={`${contactsError} 当前页面不能用于启动任务。`} />}
        <div className="robot-progress-selection"><Checkbox aria-label="选择本页所有名单" indeterminate={selected.length > 0 && selected.length < (contacts?.items || []).length} checked={Boolean(contacts?.items?.length) && contacts.items.every(row => selected.includes(row.id))} disabled={!contacts?.items?.length || Boolean(contactsError)} onChange={event => setSelected(event.target.checked ? contacts.items.map(row => row.id) : [])}>选择本页</Checkbox><Text>已选 {selected.length} 条</Text><Space wrap><Button type="primary" disabled={!selected.length || busy || Boolean(summaryError || contactsError)} onClick={() => openPreview('start')}>预览启动所选</Button><Button disabled={!selected.length || busy || Boolean(summaryError || contactsError)} onClick={() => openPreview('retry')}>预览重试所选</Button><Button disabled={!selected.length} onClick={() => setSelected([])}>清空选择</Button></Space></div>
        <ResponsiveTable rowKey="id" columns={columns} dataSource={contacts?.items || []} loading={contactsLoading} pagination={false} size="small" mobileTitleKey="name" mobileSummaryKeys={['state', 'company', 'source']} mobilePreviewKeys={['selection', 'lastReason']} mobileLabel="客户名单" locale={{ emptyText: contactsError ? '名单读取失败，请重试；无法确认当前数量。' : !contacts ? '名单尚未读取成功。' : '当前筛选没有匹配记录。' }} />
        {contacts && <Pagination className="robot-progress-pagination" aria-label="名单分页" current={page} pageSize={pageSize} total={Number(contacts.total || 0)} showSizeChanger pageSizeOptions={['20', '50', '100']} showTotal={total => `共 ${total} 条`} onChange={(nextPage, nextSize) => { setPage(nextSize === pageSize ? nextPage : 1); setPageSize(nextSize); setSelected([]); }} />}
      </Card>
      <Card className="robot-progress-runs" bordered={false}><div className="robot-progress-section-title"><div><h3>最近运行与继续任务</h3><Text type="secondary">继续仅继承原范围内未执行项，生成关联的新运行；已提交和待核对项不会自动重发。</Text></div></div>{!summary.runs?.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="尚无本系统运行记录；旧 JSON 不包含完整执行历史。" /> : summary.runs.map(run => <div className="robot-progress-run" key={run.id}><div className="robot-progress-actions"><Space wrap><Text strong>{scenarios.find(item => item.id === run.scenarioId)?.label || run.scenarioId || run.taskId}</Text><State value={run.status} /></Space><Space wrap><Button size="small" onClick={() => openDrawer({ type: 'run', id: run.id })}>查看运行明细</Button><Button size="small" disabled={ACTIVE.includes(run.status) || busy || Boolean(summaryError) || !run.scenarioId} onClick={() => openPreview('continue', run)}>预览继续任务</Button></Space></div><div className="robot-progress-run-meta"><span>运行：{run.id}</span><span>开始：{date(run.startedAt)}</span><span>结束：{date(run.finishedAt)}</span></div><div className="robot-progress-run-counts"><span>本次范围 {count(run.planned)}</span><span>已检查 {count(run.checked)}</span><span>种子已处理 {count(run.processed)}</span><span>已提交 {count(run.submitted)}</span><span>跳过 {count(run.skipped)}</span><span>失败 {count(run.failed)}</span><span>待核对 {count(run.uncertain)}</span>{(run.submissionLimit ?? run.limit) != null && <span>原提交上限 {count(run.submissionLimit ?? run.limit)}</span>}</div>{Number(run.planned) > 0 && run.checked != null && <Progress percent={Math.min(100, Math.round((Number(run.checked) / Number(run.planned)) * 100))} status={ACTIVE.includes(run.status) ? 'active' : 'normal'} format={percent => `本次检查 ${percent}%`} />}<Text className="robot-progress-note">仅表示本次固定范围进度；种子关联的候选总量未知时不计算整个名单完成率。</Text></div>)}</Card>
      <p className="robot-progress-note">名单首次导入：{date(summary.importedAt)} · 状态、正文与预约时间以本系统操作快照为准；旧数据缺失项显示未知。</p>
    </>}
    <Drawer className="robot-progress-detail" title={drawer?.type === 'run' ? '运行范围与逐条结果' : '联系人资料与操作历史'} width="min(760px, 100vw)" open={Boolean(drawer) && readable} onClose={closeDrawer} destroyOnClose>
      {detailError && <Alert type="error" showIcon message="明细读取失败" description={detailError} action={<Button onClick={loadDetail}>重试</Button>} />}
      {detailLoading && !detail ? <Spin tip="读取明细…" /> : detail && drawer?.type === 'contact' ? <>
        <Descriptions column={1} size="small" bordered><Descriptions.Item label="账号">{identifier(detail.contact || {})}</Descriptions.Item><Descriptions.Item label="邮箱">{detail.contact?.email || '未知'}</Descriptions.Item><Descriptions.Item label="公司 / 国家">{detail.contact?.company || '未知'} / {detail.contact?.country || '未知'}</Descriptions.Item><Descriptions.Item label="此场景状态"><State value={detail.contact?.state} /></Descriptions.Item><Descriptions.Item label="平台档案">{safeUrl(detail.contact?.profileUrl) ? <a href={safeUrl(detail.contact.profileUrl)} target="_blank" rel="noreferrer">{detail.contact.profileUrl}</a> : '未知'}</Descriptions.Item><Descriptions.Item label="历史标记"><Content value={detail.contact?.legacyFlags} scenario={scenarios.find(item => item.id === drawer.scenarioId)} empty="未记录历史标记" /></Descriptions.Item></Descriptions>
        {detail.contact?.identityConflict && <Alert type="warning" showIcon message="身份信息存在冲突，此记录已保护，暂不允许自动执行。" description="请核对下面原始来源中的平台账号、ID和邮箱；不能将同名直接视为同一客户。" />}
        <h3>原始来源</h3>{detail.legacySources?.length ? detail.legacySources.map((source, index) => <Content key={source.id || index} value={source} scenario={scenarios.find(item => item.id === drawer.scenarioId)} />) : <Text type="secondary">无原始来源记录。</Text>}
        <h3>当前模板 <Help title="模板是当前配置，不能作为过去已发送内容的证据；实际内容见每次尝试的提交快照。" /></h3><Content value={detail.currentTemplate} empty="此场景没有可展示的当前模板；实际提交内容见下方尝试。" />
        <h3>每次尝试与实际内容</h3><Attempts items={detail.attempts} busy={busy} onReconcile={attempt => beginAction({ type: 'reconcile', attempt })} />
        <h3>操作时间线</h3><Events items={detail.events} scenario={scenarios.find(item => item.id === (drawer.scenarioId || detail.scenarioId || detail.run?.scenarioId))} />
      </> : detail && <>
        <Descriptions column={1} size="small" bordered>{['id', 'scenarioId', 'status', 'planned', 'checked', 'processed', 'submitted', 'skipped', 'failed', 'uncertain'].map(key => <Descriptions.Item key={key} label={({ id: '运行 ID', scenarioId: '业务场景', status: '状态', planned: '本次范围', checked: '已检查', processed: '种子已处理', submitted: '已提交', skipped: '跳过', failed: '失败', uncertain: '待核对' })[key]}>{key === 'status' ? <State value={(detail.run || detail)[key]} /> : String((detail.run || detail)[key] ?? '未知')}</Descriptions.Item>)}</Descriptions>
        <h3>本次固定名单</h3>
        <ResponsiveTable rowKey="id" pagination={false} size="small" dataSource={detail.items || detail.contacts || []} mobileTitleKey="name" mobileSummaryKeys={['role', 'state']} mobileLabel="运行名单" columns={[
          { key: 'name', title: '账号', render: (_, item) => <Button type="link" onClick={() => openDrawer({ type: 'contact', id: item.id || item.contactId, scenarioId: detail.scenarioId || detail.run?.scenarioId })}>{identifier(item)}</Button> },
          { key: 'role', title: '名单类型', render: (_, item) => roleLabel(item.role, scenarios.find(entry => entry.id === (detail.scenarioId || detail.run?.scenarioId))?.actionType) },
          { key: 'state', title: '本次最近结果', render: (_, item) => { const identity = String(item.id || item.contactId); const attempt = [...(detail.attempts || [])].reverse().find(entry => String(entry.contactId) === identity); const skipped = (detail.events || []).some(entry => String(entry.contactId) === identity && entry.type === 'attempt_skipped'); return <State value={attempt?.state || (skipped ? 'skipped' : 'pending')} />; } },
        ]} />
        <h3>逐条尝试与实际内容（含关联目标）</h3><Attempts items={detail.attempts} busy={busy} onReconcile={attempt => beginAction({ type: 'reconcile', attempt })} />
        <h3>运行时间线</h3><Events items={detail.events} scenario={scenarios.find(item => item.id === (drawer.scenarioId || detail.scenarioId || detail.run?.scenarioId))} />
      </>}
    </Drawer>
    <Modal title={action?.type === 'initialize' ? '初始化数据库并导入现有名单' : action?.type === 'reconcile' ? '记录人工核对结果' : '核对本次名单与执行范围'} open={Boolean(action) && readable} width={650} confirmLoading={busy} closable={!busy} maskClosable={!busy} keyboard={!busy} cancelButtonProps={{ disabled: busy }} okText={action?.type === 'preview' ? '确认执行本次范围' : '确认保存'} cancelText="取消" okButtonProps={{ disabled: Boolean(actionDisabled) || busy }} onOk={performAction} onCancel={() => { if (!busy) { actionRequest.current += 1; setAction(null); setConfirmed(false); } }} destroyOnClose>
      {action?.type === 'initialize' ? <Alert type="info" showIcon message="使用当前环境的数据库配置，无需填写连接参数。" description="创建缺失的 robot_ 数据表，按文件哈希导入固定名单，保留已有历史状态；原始 JSON / JS 文件不覆盖。不会发送邮件、关注或聊天。" /> : action?.type === 'reconcile' ? <div className="robot-progress-reconcile"><Alert type="warning" showIcon message="请先到对应平台核对这次提交。" description="确认已提交将继续保护该项；确认未提交后才允许重新预览重试。核对结论和说明会追加保存。" /><label htmlFor="robot-reconcile-result">核对结论</label><Select id="robot-reconcile-result" style={{ width: '100%' }} value={reconcileResult} onChange={setReconcileResult} options={[{ value: 'confirmed', label: '已核实：平台已提交' }, { value: 'not_submitted', label: '已核实：平台未提交' }]} /><label htmlFor="robot-reconcile-note">核对依据（必填）</label><Input.TextArea id="robot-reconcile-note" value={reconcileNote} maxLength={1000} onChange={event => setReconcileNote(event.target.value)} placeholder="记录平台会话、预约记录等核查结果；不要填写令牌或 Cookie。" rows={3} /></div> : <div className="robot-progress-preview">{action?.loading && <Spin tip="正在固定本次名单范围…" />}{action?.preview && <><Text strong>{scenarios.find(item => item.id === action.preview.scenarioId)?.label || action.preview.scenarioId}</Text><div className="robot-progress-preview-counts"><span>可执行 <strong>{count(action.preview.eligibleCount)}</strong></span><span>保护 / 跳过 <strong>{count(action.preview.skippedCount)}</strong></span><span>待核对 <strong>{count(action.preview.uncertainCount)}</strong></span></div><Text type="secondary">预览有效期至 {date(action.preview.expiresAt)}；版本或状态变化后需重新预览。</Text>{expired && <Alert type="warning" message="预览已过期，请取消后重新预览。" />}<ul className="robot-progress-preview-items">{action.preview.items?.map((item, index) => <li key={item.id || index}>{item.name || item.email || item.contactId || item.id || `记录 ${index + 1}`} <State value={item.state} />{item.reason || item.lastReason || ''}</li>)}</ul><Alert type="warning" showIcon message="执行会按任务规则实际预约邮件、关注或发送私信。" description="只处理本次允许执行的固定范围；已确认、历史保护和待核对项跳过。单次提交上限仍然生效，流程结束不表示送达或回复。" /></>}</div>}
      {actionError && <Alert className="robot-alert" type="error" showIcon message="操作未完成" description={actionError} />}
      {action?.type === 'preview' && !action.loading && !action.preview && actionError && <Button disabled={busy} onClick={() => preparePreview(action.selection)}>重新读取执行预览</Button>}
      <Checkbox className="robot-progress-confirm" checked={confirmed} onChange={event => setConfirmed(event.target.checked)}>{action?.type === 'preview' ? '我已核对所选名单、场景与实际动作，确认执行' : '我已了解影响，确认保存本次操作'}</Checkbox>
    </Modal>
  </section>;
}
export default RobotProgress;
