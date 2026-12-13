import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import moment from 'moment';
import { Alert, Button, Card, Col, DatePicker, Drawer, Empty, Input, message, Row, Space, Spin, Statistic, Table, Tabs, Tag, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import PageHeading from './PageHeading';
import {
  getWebsiteAnalytics,
  getWebsiteAnalyticsIps,
  getWebsiteAnalyticsPaths,
  getWebsiteAnalyticsPathSources,
  lookupWebsiteAnalyticsGeoIp,
} from './API/analytics';
import './Analytics.css';
const {
  inclusiveRangeDays,
  updateAnalyticsRangeDraft,
  isDateOutsideAnalyticsRange,
} = require('./analyticsDateRange');

const { RangePicker } = DatePicker;
const { Text } = Typography;
const DEVICE_LABELS = { desktop: '桌面端', mobile: '手机', tablet: '平板', unknown: '未知设备' };
const GEO_STATUS_LABELS = { pending: '排队中', processing: '查询中', retry: '稍后重试', resolved: '已匹配', unavailable: '无地域数据' };
const IS_LOCAL_ANALYTICS = ['localhost', '127.0.0.1'].includes(window.location.hostname);
const isSmallScreen = () => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 767px)').matches;
const initialRange = () => [moment().subtract(29, 'days').startOf('day'), moment().endOf('day')];
const count = value => Number(value || 0).toLocaleString('zh-CN');

function Analytics() {
  const [range, setRange] = useState(initialRange);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [token, setToken] = useState('');
  const [tokenDraft, setTokenDraft] = useState('');
  const [tokenRequired, setTokenRequired] = useState(false);
  const [tokenMissing, setTokenMissing] = useState(false);
  const [tokenError, setTokenError] = useState('');
  const [selectingRange, setSelectingRange] = useState(null);
  const [selectingRangeEndpoint, setSelectingRangeEndpoint] = useState(null);
  const [rangeError, setRangeError] = useState('');
  const [ipTokenInput, setIpTokenInput] = useState(() => window.sessionStorage.getItem('analytics-ip-token') || '');
  const [ipToken, setIpToken] = useState(() => window.sessionStorage.getItem('analytics-ip-token') || '');
  const [ipPage, setIpPage] = useState(1);
  const [ipPageSize, setIpPageSize] = useState(20);
  const [ipData, setIpData] = useState(null);
  const [ipLoading, setIpLoading] = useState(false);
  const [ipError, setIpError] = useState('');
  const [geoLookupBusyKey, setGeoLookupBusyKey] = useState('');
  const [pathSearchInput, setPathSearchInput] = useState('');
  const [pathSearch, setPathSearch] = useState('');
  const [pathPage, setPathPage] = useState(1);
  const [pathPageSize, setPathPageSize] = useState(20);
  const [pathData, setPathData] = useState(null);
  const [pathLoading, setPathLoading] = useState(false);
  const [pathError, setPathError] = useState('');
  const [selectedPath, setSelectedPath] = useState('');
  const [pathSources, setPathSources] = useState(null);
  const [pathSourcesLoading, setPathSourcesLoading] = useState(false);
  const [pathSourcesError, setPathSourcesError] = useState('');
  const [isMobileMapping, setIsMobileMapping] = useState(isSmallScreen);
  const [sourcesDrawerOpen, setSourcesDrawerOpen] = useState(false);
  const [mobileSourceTab, setMobileSourceTab] = useState('referrers');
  const [referrerPage, setReferrerPage] = useState(1);
  const [referrerPageSize, setReferrerPageSize] = useState(20);
  const [geoPage, setGeoPage] = useState(1);
  const [geoPageSize, setGeoPageSize] = useState(20);
  const requestVersion = useRef(0);
  const ipRequestVersion = useRef(0);
  const pathRequestVersion = useRef(0);
  const pathSourcesRequestVersion = useRef(0);
  const from = range?.[0]?.format('YYYY-MM-DD');
  const to = range?.[1]?.format('YYYY-MM-DD');
  const visibleData = data?.from === from && data?.to === to ? data : null;
  const pathResultMatchesFilter = pathData?.from === from && pathData?.to === to && pathData?.search === pathSearch;
  const visiblePathData = pathResultMatchesFilter && pathData?.page === pathPage && pathData?.pageSize === pathPageSize ? pathData : null;
  const currentPathSources = pathSources?.path === selectedPath && pathSources?.from === from && pathSources?.to === to ? pathSources : null;

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const media = window.matchMedia('(max-width: 767px)');
    const handleChange = event => setIsMobileMapping(event.matches);
    if (media.addEventListener) media.addEventListener('change', handleChange);
    else media.addListener(handleChange);
    return () => {
      if (media.removeEventListener) media.removeEventListener('change', handleChange);
      else media.removeListener(handleChange);
    };
  }, []);

  const load = useCallback(async () => {
    if (!from || !to) return;
    const version = requestVersion.current + 1;
    requestVersion.current = version;
    setLoading(true);
    setError('');
    try {
      const result = await getWebsiteAnalytics({ from, to }, token);
      if (requestVersion.current === version) {
        setData(result);
        setTokenRequired(false);
        setTokenMissing(false);
        setTokenError('');
      }
    } catch (loadError) {
      if (requestVersion.current === version) {
        if (loadError.status === 401) {
          setTokenRequired(true);
          setTokenError(token ? '令牌无效，请检查后重试。' : '生产环境访问分析需要读取令牌。');
          setError('');
        } else if (loadError.status === 503 && String(loadError.message).includes('令牌尚未配置')) {
          setTokenMissing(true);
          setTokenRequired(false);
          setError('');
        } else setError(loadError.message || '访问统计读取失败。');
      }
    } finally {
      if (requestVersion.current === version) setLoading(false);
    }
  }, [from, to, token]);

  useEffect(() => { load(); }, [load]);

  const loadIps = useCallback(async () => {
    if (!from || !to || (!ipToken && !IS_LOCAL_ANALYTICS)) return;
    const version = ipRequestVersion.current + 1;
    ipRequestVersion.current = version;
    setIpLoading(true);
    setIpError('');
    try {
      const result = await getWebsiteAnalyticsIps({ from, to, page: ipPage, pageSize: ipPageSize }, ipToken);
      if (ipRequestVersion.current === version) setIpData(result);
    } catch (loadError) {
      if (ipRequestVersion.current === version) setIpError(loadError.message || 'IP 明细读取失败。');
    } finally {
      if (ipRequestVersion.current === version) setIpLoading(false);
    }
  }, [from, to, ipToken, ipPage, ipPageSize]);

  useEffect(() => { setIpPage(1); }, [from, to]);
  useEffect(() => { loadIps(); }, [loadIps]);

  const loadPaths = useCallback(async () => {
    if (!from || !to || (!token && !IS_LOCAL_ANALYTICS)) return;
    const version = pathRequestVersion.current + 1;
    pathRequestVersion.current = version;
    setPathLoading(true);
    setPathError('');
    try {
      const result = await getWebsiteAnalyticsPaths({
        from,
        to,
        q: pathSearch,
        page: pathPage,
        pageSize: pathPageSize,
      }, token);
      if (pathRequestVersion.current === version) setPathData(result);
    } catch (loadError) {
      if (pathRequestVersion.current === version && loadError.status !== 401) {
        setPathError(loadError.message || '页面路径读取失败。');
      }
    } finally {
      if (pathRequestVersion.current === version) setPathLoading(false);
    }
  }, [from, to, token, pathSearch, pathPage, pathPageSize]);

  useEffect(() => { setPathPage(1); }, [from, to, pathSearch]);
  useEffect(() => { loadPaths(); }, [loadPaths]);
  useEffect(() => {
    setReferrerPage(1);
    setGeoPage(1);
  }, [from, to, selectedPath]);

  const loadPathSources = useCallback(async () => {
    if (!from || !to || !selectedPath || (!token && !IS_LOCAL_ANALYTICS)) return;
    const version = pathSourcesRequestVersion.current + 1;
    pathSourcesRequestVersion.current = version;
    setPathSourcesLoading(true);
    setPathSourcesError('');
    try {
      const result = await getWebsiteAnalyticsPathSources({
        from,
        to,
        path: selectedPath,
        referrerPage,
        referrerPageSize,
        geoPage,
        geoPageSize,
      }, token);
      if (pathSourcesRequestVersion.current === version) setPathSources(result);
    } catch (loadError) {
      if (pathSourcesRequestVersion.current === version && loadError.status !== 401) {
        setPathSourcesError(loadError.message || '页面来源读取失败。');
      }
    } finally {
      if (pathSourcesRequestVersion.current === version) setPathSourcesLoading(false);
    }
  }, [from, to, token, selectedPath, referrerPage, referrerPageSize, geoPage, geoPageSize]);

  useEffect(() => { loadPathSources(); }, [loadPathSources]);

  const daily = useMemo(() => {
    const values = new Map((visibleData?.daily || []).map(item => [item.date, item]));
    const rows = [];
    const cursor = moment(from);
    const end = moment(to);
    while (cursor.isSameOrBefore(end, 'day')) {
      const date = cursor.format('YYYY-MM-DD');
      rows.push(values.get(date) || { date, pv: 0, uv: 0 });
      cursor.add(1, 'day');
    }
    return rows;
  }, [visibleData, from, to]);
  const maxPv = Math.max(1, ...daily.map(item => item.pv));

  const pageColumns = [
    { title: '页面', dataIndex: 'path', key: 'path', ellipsis: true },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 90, render: count },
    { title: 'UV', dataIndex: 'uv', key: 'uv', width: 90, render: count },
  ];
  const mappingPathColumns = [
    {
      title: '页面路径', dataIndex: 'path', key: 'path', ellipsis: true,
      render: value => <Button
        className="analytics-path-select"
        type="link"
        title={value}
        aria-label={selectedPath === value ? '当前路径' : '查看来源'}
        aria-pressed={selectedPath === value}
        disabled={selectedPath === value && !isMobileMapping}
        onClick={event => { event.stopPropagation(); selectPath(value); }}
      >{value}</Button>,
    },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 86, render: count },
    { title: 'UV', dataIndex: 'uv', key: 'uv', width: 86, render: count },
  ];
  const referrerColumns = [
    { title: '来源域名', dataIndex: 'domain', key: 'domain', ellipsis: true, render: value => value || '直接访问' },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 90, render: count },
  ];
  const pathReferrerColumns = [
    { title: '来源域名', dataIndex: 'domain', key: 'domain', ellipsis: true, render: value => value || '直接访问' },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 76, render: count },
    { title: 'UV', dataIndex: 'uv', key: 'uv', width: 76, render: count },
  ];
  const pathGeoColumns = [
    { title: '国家/地区', dataIndex: 'country', key: 'country', width: 150, render: (value, row) => row.countryCode ? value + '（' + row.countryCode + '）' : value },
    { title: '省 / 州', dataIndex: 'region', key: 'region', width: 120, render: value => value || '—' },
    { title: '城市', dataIndex: 'city', key: 'city', width: 120 },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 76, render: count },
    { title: 'UV', dataIndex: 'uv', key: 'uv', width: 76, render: count },
  ];
  const countryColumns = [
    { title: '国家/地区', dataIndex: 'country', key: 'country', render: (value, row) => row.code ? value + '（' + row.code + '）' : value },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 80, render: count },
    { title: 'IP', dataIndex: 'uv', key: 'uv', width: 80, render: count },
  ];
  const cityColumns = [
    { title: '国家 / 省州 / 城市', key: 'location', ellipsis: true, render: (_, row) => [row.country, row.region, row.city].filter(Boolean).join(' · ') },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 70, render: count },
    { title: 'IP', dataIndex: 'uv', key: 'uv', width: 70, render: count },
  ];
  const runGeoLookup = async row => {
    setGeoLookupBusyKey(row.visitorKey);
    try {
      const result = await lookupWebsiteAnalyticsGeoIp(row.visitorKey, ipToken);
      if (result.status === 'resolved') message.success('IP 地域信息已更新。');
      else if (result.status === 'unavailable') message.info('DB-IP 暂无该 IP 的国家或城市数据。');
      else if (result.status === 'quota_paused') message.warning('DB-IP 免费额度已触顶，队列会在暂停结束后继续。');
      else if (result.status === 'daily_limit_reached') message.warning('已达到系统每日安全额度，稍后会自动继续。');
      else if (result.status === 'retry_queued') message.warning('本次查询未成功，已加入自动重试队列。');
      else if (result.status === 'non_public_ip') message.info('该 IP 不是公网地址，不会发送给 DB-IP。');
      else if (result.status === 'busy') message.info('后台正在处理其他 IP，请稍后刷新。');
      else if (result.status === 'no_pending') message.info('该 IP 已在查询，或已没有待补地域数据。');
      else message.error('地域查询暂时失败，请稍后重试。');
      await Promise.all([load(), loadIps()]);
    } catch (lookupError) {
      message.error(lookupError.message || '地域查询失败。');
    } finally {
      setGeoLookupBusyKey('');
    }
  };
  const ipColumns = [
    { title: '访问 IP', dataIndex: 'ip', key: 'ip', width: 150, render: (value, row) => value || ('历史日志待回填（' + row.visitorKey.slice(0, 8) + '）') },
    { title: '国家', dataIndex: 'country', key: 'country', width: 130, render: (value, row) => value || (row.geoStatus === 'unavailable' ? '未知' : '待查询') },
    { title: '省 / 州', dataIndex: 'region', key: 'region', width: 130, render: value => value || '—' },
    { title: '城市', dataIndex: 'city', key: 'city', width: 130, render: value => value || '—' },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 76, render: count },
    { title: '最近访问', dataIndex: 'lastVisit', key: 'lastVisit', width: 150, render: value => value ? moment(value).format('YYYY-MM-DD HH:mm') : '—' },
    {
      title: '归属状态',
      dataIndex: 'geoStatus',
      key: 'geoStatus',
      width: 100,
      render: value => <Tag color={value === 'resolved' ? 'green' : value === 'retry' ? 'orange' : 'default'}>{GEO_STATUS_LABELS[value] || '未回填'}</Tag>,
    },
    {
      title: '操作',
      key: 'geoLookupAction',
      width: 118,
      fixed: 'right',
      render: (_, row) => !row.ip || (row.country && row.city) || row.geoStatus === 'processing'
        ? '—'
        : <Button
          size="small"
          type="link"
          loading={geoLookupBusyKey === row.visitorKey}
          disabled={Boolean(geoLookupBusyKey && geoLookupBusyKey !== row.visitorKey)}
          onClick={() => runGeoLookup(row)}
        >立即拉取</Button>,
    },
  ];
  const submitIpToken = () => {
    const value = ipTokenInput.trim();
    if (!value) {
      window.sessionStorage.removeItem('analytics-ip-token');
      setIpToken('');
      setIpData(null);
      setIpError('');
      return;
    }
    window.sessionStorage.setItem('analytics-ip-token', value);
    setIpPage(1);
    setIpToken(value);
  };
  const chooseDays = days => {
    setRange([moment().subtract(days - 1, 'days').startOf('day'), moment().endOf('day')]);
    setSelectingRange(null);
    setSelectingRangeEndpoint(null);
    setRangeError('');
  };
  const disableOutOfRangeDate = current => isDateOutsideAnalyticsRange(current, selectingRange, selectingRangeEndpoint);
  const handleCalendarChange = (value, _dateStrings, info) => {
    const result = updateAnalyticsRangeDraft(selectingRange || range, value, info?.range);
    setSelectingRange(result.range);
    setSelectingRangeEndpoint(result.activeEndpoint);
    setRangeError(result.error);
    if (result.complete) {
      setRange(result.range);
      setSelectingRange(null);
      setSelectingRangeEndpoint(null);
    }
  };
  const handleRangeChange = value => {
    if (!value?.[0] || !value?.[1]) return;
    if (inclusiveRangeDays(value) > 90) {
      setRangeError('统计区间最多 90 天。');
      return;
    }
    setRange(value);
    setSelectingRange(null);
    setSelectingRangeEndpoint(null);
    setRangeError('');
  };
  const selectPath = value => {
    if (value && value === selectedPath) {
      if (isMobileMapping) setSourcesDrawerOpen(true);
      return;
    }
    setSelectedPath(value);
    setReferrerPage(1);
    setGeoPage(1);
    setPathSources(null);
    setPathSourcesError('');
    setMobileSourceTab('referrers');
    setSourcesDrawerOpen(Boolean(value && isMobileMapping));
  };
  const submitPathSearch = value => {
    const nextSearch = String(value || '').trim();
    setPathSearchInput(String(value || ''));
    setPathPage(1);
    if (nextSearch !== pathSearch) selectPath('');
    setPathSearch(nextSearch);
  };

  const renderReferrerGroup = () => <section className="analytics-source-group" aria-label="来源域名统计">
    <div className="analytics-source-group-heading">
      <div>
        <Text strong>来源域名</Text>
        <Text type="secondary">包含直接访问</Text>
      </div>
      <Text type="secondary">{pathSourcesLoading ? '读取中…' : count(currentPathSources?.referrers?.total) + ' 项'}</Text>
    </div>
    <Table
      size="small"
      rowKey="domain"
      columns={pathReferrerColumns}
      dataSource={currentPathSources?.referrers?.page === referrerPage && currentPathSources?.referrers?.pageSize === referrerPageSize ? currentPathSources.referrers?.items || [] : []}
      pagination={{
        current: referrerPage,
        pageSize: referrerPageSize,
        total: currentPathSources?.referrers?.total || 0,
        showSizeChanger: true,
        pageSizeOptions: ['10', '20', '50', '100'],
        showTotal: total => '共 ' + count(total) + ' 个来源',
        onChange: (page, pageSize) => {
          setReferrerPage(page);
          setReferrerPageSize(pageSize);
        },
      }}
      scroll={{ x: 300 }}
      locale={{ emptyText: '暂无来源域名' }}
    />
  </section>;

  const renderGeographyGroup = () => <section className="analytics-source-group" aria-label="国家与城市统计">
    <div className="analytics-source-group-heading">
      <div>
        <Text strong>国家 / 城市</Text>
        <Text type="secondary">只统计已匹配地域的访客</Text>
      </div>
      <Text type="secondary">{pathSourcesLoading ? '读取中…' : count(currentPathSources?.geographies?.total) + ' 项'}</Text>
    </div>
    <Table
      size="small"
      rowKey={row => [row.countryCode, row.region, row.city].join(':')}
      columns={pathGeoColumns}
      dataSource={currentPathSources?.geographies?.page === geoPage && currentPathSources?.geographies?.pageSize === geoPageSize ? currentPathSources.geographies?.items || [] : []}
      pagination={{
        current: geoPage,
        pageSize: geoPageSize,
        total: currentPathSources?.geographies?.total || 0,
        showSizeChanger: true,
        pageSizeOptions: ['10', '20', '50', '100'],
        showTotal: total => '共 ' + count(total) + ' 个地域',
        onChange: (page, pageSize) => {
          setGeoPage(page);
          setGeoPageSize(pageSize);
        },
      }}
      scroll={{ x: 500 }}
      locale={{ emptyText: '暂无已解析地域' }}
    />
  </section>;

  const sourceTables = isMobileMapping
    ? <Tabs activeKey={mobileSourceTab} onChange={setMobileSourceTab} className="analytics-source-tabs">
      <Tabs.TabPane tab="来源域名" key="referrers">{renderReferrerGroup()}</Tabs.TabPane>
      <Tabs.TabPane tab="国家 / 城市" key="geographies">{renderGeographyGroup()}</Tabs.TabPane>
    </Tabs>
    : <div className="analytics-source-grid">{renderReferrerGroup()}{renderGeographyGroup()}</div>;

  const sourceDetails = selectedPath ? <div className="analytics-source-content">
    <div className="analytics-source-header">
      <div className="analytics-source-path">
        <Text type="secondary">当前页面</Text>
        <Text strong title={selectedPath}>{selectedPath}</Text>
        <Text type="secondary">地域按访客当前已匹配位置统计；历史 SPA 路由来源可能不完整。</Text>
      </div>
      {!isMobileMapping && <Button type="link" size="small" onClick={() => selectPath('')}>清除选择</Button>}
    </div>
    {pathSourcesError && <Alert className="analytics-alert analytics-ip-alert" type="error" showIcon message="页面来源读取失败" description={pathSourcesError} action={<Button size="small" onClick={loadPathSources}>重试</Button>} />}
    <Spin spinning={pathSourcesLoading}>
      {sourceTables}
    </Spin>
  </div> : <div className="analytics-source-empty">
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择一个页面路径" />
    <Text type="secondary">查看该页面的来源域名与访客地域</Text>
  </div>;

  return (
    <div className="analytics-page">
      <PageHeading compact eyebrow="SITE ANALYTICS" title="访问分析" />
      {tokenRequired && <Card className="analytics-filter" bordered={false}>
        <Space direction="vertical" style={{ width: '100%' }}>
          <Text strong>访问分析读取令牌</Text>
          <Text type="secondary">令牌仅保留在当前页面内存，不会保存到浏览器存储。</Text>
          <Space wrap>
            <Input.Password aria-label="访问分析读取令牌" autoComplete="new-password" value={tokenDraft} onChange={event => setTokenDraft(event.target.value)} onPressEnter={() => { setToken(tokenDraft.trim()); setTokenDraft(''); }} placeholder="任务控制令牌" />
            <Button type="primary" disabled={!tokenDraft.trim()} onClick={() => { setToken(tokenDraft.trim()); setTokenDraft(''); }}>验证并读取</Button>
          </Space>
          {tokenError && <Text type="danger">{tokenError}</Text>}
        </Space>
      </Card>}
      {tokenMissing && <Alert className="analytics-alert" type="error" showIcon message="访问分析令牌未配置" description="请在生产 API 配置中设置 TASK_CONTROL_TOKEN 并重启服务。" />}
      <Card className="analytics-filter" bordered={false}>
        <Space wrap>
          <Text strong>统计区间</Text>
          <RangePicker value={selectingRange || range} allowClear={false} allowEmpty={[true, true]} disabledDate={disableOutOfRangeDate} onCalendarChange={handleCalendarChange} onChange={handleRangeChange} />
          {rangeError && <Text type="danger">{rangeError}</Text>}
          {selectingRange && (!selectingRange[0] || !selectingRange[1]) && <Space>
            <Text type="secondary">已选{selectingRange[0] ? '开始' : '结束'}日期，请选择另一端（最多 90 天）。统计仍显示上次已提交区间。</Text>
            <Button type="link" size="small" onClick={() => { setSelectingRange(null); setSelectingRangeEndpoint(null); setRangeError(''); }}>取消选择</Button>
          </Space>}
          <Button onClick={() => chooseDays(7)}>近 7 天</Button>
          <Button onClick={() => chooseDays(30)}>近 30 天</Button>
          <Button onClick={() => chooseDays(90)}>近 90 天</Button>
          <Button icon={<ReloadOutlined />} onClick={() => { load(); loadIps(); loadPaths(); loadPathSources(); }} loading={loading || ipLoading || pathLoading || pathSourcesLoading}>刷新</Button>
        </Space>
        <Text className="analytics-filter-note" type="secondary">统计 xyglassaccessories.com 与 www 站点页面访问；PV 排除静态资源、API、socket 和常见爬虫。完整页面请求由 Nginx 记录（包括无 JavaScript 的首次访问），客户端路由切换由页面脚本补充；关闭 JavaScript 时的客户端内部切换无法统计。旧 combined 日志不含 Host，历史值为近似统计，且无法还原历史客户端路由；UV 按客户端 IP 去重。</Text>
      </Card>

      {error && <Alert className="analytics-alert" type="error" showIcon message="访问统计读取失败" description={error} />}
      {data && !data.collector?.configured && <Alert className="analytics-alert" type="warning" showIcon message="Nginx 访问日志尚未接入" description="请在当前环境的 ImportGenius 配置文件中设置 IMPORTGENIUS_ANALYTICS_ACCESS_LOG，并确认 Nginx 使用 combined 访问日志格式。" />}
      {data?.collector?.configured && !data.collector?.logReadable && <Alert className="analytics-alert" type="error" showIcon message="API 无法读取 Nginx 日志" description="请确认运行 API 的系统用户有权读取配置的 access log 文件。" />}
      {data?.collector?.configured && !data.collector?.watching && <Alert className="analytics-alert" type="warning" showIcon message="Nginx 日志监听未运行" description="API 正在尝试重新连接日志目录；成功后会在 access log 变更时自动入库。" />}
      {data?.collector?.watching && !data.collector?.liveStarted && !['waiting_for_first_log', 'missing_host'].includes(data.collector?.lastError) && <Alert className="analytics-alert" type="info" showIcon message="实时日志初次同步中" description="采集器正在读取当前日志并保存检查点；之后只在 Nginx access log 变更时增量入库。" />}
      {data?.collector?.watching && data.collector?.liveStarted && !data.collector?.historyComplete && <Alert className="analytics-alert" type="info" showIcon message="实时采集已启动，历史日志尚未回填" description="旧共享日志可通过一次性导入脚本回填；由于日志不含 Host 且不记录客户端路由切换，历史统计为近似值。" />}
      {data?.collector?.lastError === 'waiting_for_first_log' && <Alert className="analytics-alert" type="info" showIcon message="等待 Nginx 首条访问记录" description="日志文件目前为空；收到第一条带 Host 的记录后将开始实时统计。" />}
      {data?.collector?.lastError === 'missing_host' && <Alert className="analytics-alert" type="error" showIcon message="实时 Nginx 日志缺少 Host 字段" description="为避免混入其他域名的访问，当前记录不会入库。请按 Nginx 示例在 log_format 末尾添加 $http_host，然后重新加载 Nginx。" />}
      {data?.collector?.watching && !data.collector?.healthy && data.collector?.lastError && !['waiting_for_first_log', 'missing_host'].includes(data.collector.lastError) && <Alert className="analytics-alert" type="warning" showIcon message="Nginx 访问采集暂不可用" description="采集器检测到读取或入库问题，会自动重试。" />}
      {data?.collector?.healthy && data.collector?.lastIngestAt && <Alert className="analytics-alert" type="success" showIcon message={`Nginx 日志监听正常 · 最近处理 ${data.collector.lastIngestAt}`} />}
      {visibleData?.geoLookup?.pending > 0 && <Alert className="analytics-alert" type="info" showIcon message="IP 地域查询排队中" description={'待查 ' + count(visibleData.geoLookup.pending) + ' 个 IP；每天 02:05（上海时间）开始批量补查，每批 10 个，最多 450 个 IP/24 小时（含新 IP 即时查询）。'} />}
      {visibleData?.geoLookup?.pausedUntil && <Alert className="analytics-alert" type="warning" showIcon message="DB-IP 免费额度触发暂停" description={'预计恢复时间：' + moment(visibleData.geoLookup.pausedUntil).format('YYYY-MM-DD HH:mm') + '。待查 IP 会保留并自动重试。'} />}

      <Spin spinning={loading}>
        <Row gutter={[16, 16]} className="analytics-summary-row">
          <Col xs={12} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="页面浏览量 · PV" value={count(visibleData?.totals?.pv)} /></Card></Col>
          <Col xs={12} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="独立访客 · UV" value={count(visibleData?.totals?.uv)} /></Card></Col>
          <Col xs={24} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="平均每位访客浏览页数" value={visibleData?.totals?.uv ? (visibleData.totals.pv / visibleData.totals.uv).toFixed(2) : '0.00'} /></Card></Col>
        </Row>

        <Card
          className="analytics-panel"
          bordered={false}
          title="访问 IP 与地域"
          extra={IS_LOCAL_ANALYTICS ? null : <Space wrap>
            <Input.Password
              aria-label="IP 分析访问令牌"
              value={ipTokenInput}
              onChange={event => setIpTokenInput(event.target.value)}
              onPressEnter={submitIpToken}
              placeholder="IP 明细访问令牌"
              autoComplete="current-password"
              style={{ width: 210 }}
            />
            <Button type="primary" onClick={submitIpToken} loading={ipLoading}>读取 IP 明细</Button>
          </Space>}
        >
          <Text type="secondary" className="analytics-filter-note">
            实时 Nginx 入库发现的新 IP 会异步立即查询；存量待查 IP 每天 02:05（上海时间）起批量补查，每批 10 个、最多 450 个 IP/24 小时。明细行也支持手动查询，所有查询共用额度。IP 会发送给 DB-IP 免费接口（HTTP），归属是网络位置估算。
            {' '}<a href="https://db-ip.com" target="_blank" rel="noreferrer">IP Geolocation by DB-IP</a>
          </Text>
          {ipError && <Alert className="analytics-alert analytics-ip-alert" type="warning" showIcon message="IP 明细不可用" description={ipError} />}
          {!IS_LOCAL_ANALYTICS && !ipToken && <Alert className="analytics-alert analytics-ip-alert" type="info" showIcon message="输入 IP 分析令牌后查看明细" description="生产配置需设置 IMPORTGENIUS_ANALYTICS_IP_TOKEN；该令牌只保护 IP 明细和手动地域查询。" />}
          <Spin spinning={ipLoading}>
            <Table
              className="analytics-ip-table"
              size="small"
              rowKey="visitorKey"
              columns={ipColumns}
              dataSource={ipData?.items || []}
              scroll={{ x: 1038 }}
              pagination={{
                current: ipData?.page || ipPage,
                pageSize: ipData?.pageSize || ipPageSize,
                total: ipData?.total || 0,
                showSizeChanger: true,
                pageSizeOptions: ['10', '20', '50', '100'],
                showTotal: total => '共 ' + count(total) + ' 个 IP',
                onChange: (page, pageSize) => {
                  setIpPage(page);
                  setIpPageSize(pageSize);
                },
              }}
              locale={{ emptyText: ipToken || IS_LOCAL_ANALYTICS ? '所选时段暂无 IP 访问' : '输入访问令牌后显示 IP 明细' }}
            />
          </Spin>
        </Card>

        <Row gutter={[16, 16]}>
          <Col xs={24} xl={9}>
            <Card className="analytics-panel" bordered={false} title="国家 / 地区">
              <Table size="small" rowKey={(row, index) => row.code + ':' + row.country + ':' + index} columns={countryColumns} dataSource={visibleData?.countries || []} pagination={false} scroll={{ x: 320 }} locale={{ emptyText: '暂无地域数据' }} />
            </Card>
          </Col>
          <Col xs={24} xl={15}>
            <Card className="analytics-panel" bordered={false} title="省州 / 城市">
              <Table size="small" rowKey={(row, index) => [row.countryCode, row.region, row.city, index].join(':')} columns={cityColumns} dataSource={visibleData?.cities || []} pagination={false} scroll={{ x: 420 }} locale={{ emptyText: '暂无城市数据' }} />
            </Card>
          </Col>
        </Row>

        <Card className="analytics-panel" bordered={false} title="每日访问趋势" extra={<Text type="secondary">按 Asia/Shanghai 日期</Text>}>
          {daily.length ? <>
            <div className="analytics-chart-legend"><span><i className="analytics-legend-pv" />PV</span><span><i className="analytics-legend-uv" />UV</span></div>
            <div className="analytics-chart" role="img" aria-label="每日 PV 和 UV 柱状图">
              {daily.map(item => <div className="analytics-chart-day" key={item.date} title={`${item.date} · PV ${count(item.pv)} · UV ${count(item.uv)}`}>
                <div className="analytics-chart-bars">
                  <span className="analytics-bar-pv" style={{ height: `${Math.max(item.pv ? 3 : 0, item.pv / maxPv * 100)}%` }} />
                  <span className="analytics-bar-uv" style={{ height: `${Math.max(item.uv ? 3 : 0, item.uv / maxPv * 100)}%` }} />
                </div>
                <Text type="secondary">{moment(item.date).format('MM-DD')}</Text>
              </div>)}
            </div>
          </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="所选时段暂无访问记录" />}
        </Card>

        <Row gutter={[16, 16]}>
          <Col xs={24} xl={14}>
            <Card className="analytics-panel" bordered={false} title="热门页面">
              <Table size="small" rowKey="path" columns={pageColumns} dataSource={visibleData?.pages || []} pagination={false} scroll={{ x: 340 }} locale={{ emptyText: '暂无页面数据' }} />
            </Card>
          </Col>
          <Col xs={24} xl={10}>
            <Card className="analytics-panel" bordered={false} title="访问来源">
              <Table size="small" rowKey="domain" columns={referrerColumns} dataSource={visibleData?.referrers || []} pagination={false} scroll={{ x: 280 }} locale={{ emptyText: '暂无来源数据' }} />
            </Card>
          </Col>
        </Row>

        <Card className="analytics-panel analytics-page-mapping" bordered={false} title="页面来源映射" extra={<Text type="secondary">沿用上方日期范围</Text>}>
          <div className="analytics-mapping-grid">
            <section className="analytics-path-browser" aria-label="页面路径列表">
              <div className="analytics-path-browser-heading">
                <div>
                  <Text strong>页面路径</Text>
                  <Text type="secondary">{pathLoading ? '正在更新…' : pathResultMatchesFilter ? '共 ' + count(pathData?.total) + ' 条，按 PV 排序' : '按 PV 从高到低'}</Text>
                </div>
              </div>
              <Input.Search
                className="analytics-mapping-search"
                aria-label="搜索页面路径"
                value={pathSearchInput}
                onChange={event => {
                  setPathSearchInput(event.target.value);
                  if (!event.target.value) submitPathSearch('');
                }}
                onSearch={submitPathSearch}
                allowClear
                enterButton="搜索"
                placeholder="搜索路径，例如 /spanish/home"
                maxLength={255}
              />
              {pathError && <Alert className="analytics-alert analytics-ip-alert" type="error" showIcon message="页面路径读取失败" description={pathError} action={<Button size="small" onClick={loadPaths}>重试</Button>} />}
              <Spin spinning={pathLoading}>
                <Table
                  className="analytics-path-table"
                  size="small"
                  rowKey="path"
                  columns={mappingPathColumns}
                  dataSource={visiblePathData?.items || []}
                  pagination={{
                    current: pathPage,
                    pageSize: pathPageSize,
                    total: pathResultMatchesFilter ? pathData?.total || 0 : 0,
                    showSizeChanger: true,
                    pageSizeOptions: ['10', '20', '50', '100'],
                    showTotal: total => '共 ' + count(total) + ' 条路径',
                    onChange: (page, pageSize) => {
                      setPathPage(page);
                      setPathPageSize(pageSize);
                    },
                  }}
                  onRow={row => ({ onClick: () => selectPath(row.path) })}
                  rowClassName={row => row.path === selectedPath ? 'analytics-path-selected' : ''}
                  scroll={{ x: 340 }}
                  locale={{ emptyText: pathSearch ? '没有匹配的页面路径' : '所选日期暂无页面路径' }}
                />
              </Spin>
            </section>
            {!isMobileMapping && <section className="analytics-source-browser" aria-label="页面来源详情">{sourceDetails}</section>}
          </div>
          {isMobileMapping && <Drawer
            className="analytics-sources-drawer"
            title="页面来源"
            placement="bottom"
            height="86vh"
            visible={isMobileMapping && sourcesDrawerOpen && Boolean(selectedPath)}
            onClose={() => setSourcesDrawerOpen(false)}
            destroyOnClose={false}
          >
            {sourceDetails}
          </Drawer>}
        </Card>

        <Card className="analytics-panel" bordered={false} title="设备类型">
          <div className="analytics-device-list">
            {(visibleData?.devices || []).map(item => <div className="analytics-device-row" key={item.device}>
              <Text>{DEVICE_LABELS[item.device] || item.device}</Text><Text strong>{count(item.pv)} PV</Text>
            </div>)}
            {!visibleData?.devices?.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无设备数据" />}
          </div>
        </Card>
      </Spin>
    </div>
  );
}

export default Analytics;
