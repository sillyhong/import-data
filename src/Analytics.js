import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import moment from 'moment';
import { Alert, Button, Card, Col, DatePicker, Empty, Input, Row, Space, Spin, Statistic, Table, Typography } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import PageHeading from './PageHeading';
import { getWebsiteAnalytics } from './API/analytics';
import './Analytics.css';
const {
  inclusiveRangeDays,
  updateAnalyticsRangeDraft,
  isDateOutsideAnalyticsRange,
} = require('./analyticsDateRange');

const { RangePicker } = DatePicker;
const { Text } = Typography;
const DEVICE_LABELS = { desktop: '桌面端', mobile: '手机', tablet: '平板', unknown: '未知设备' };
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
  const requestVersion = useRef(0);
  const from = range?.[0]?.format('YYYY-MM-DD');
  const to = range?.[1]?.format('YYYY-MM-DD');
  const visibleData = data?.from === from && data?.to === to ? data : null;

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
  const referrerColumns = [
    { title: '来源域名', dataIndex: 'domain', key: 'domain', ellipsis: true, render: value => value || '直接访问' },
    { title: 'PV', dataIndex: 'pv', key: 'pv', width: 90, render: count },
  ];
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
          <Button icon={<ReloadOutlined />} onClick={load} loading={loading}>刷新</Button>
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

      <Spin spinning={loading}>
        <Row gutter={[16, 16]} className="analytics-summary-row">
          <Col xs={12} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="页面浏览量 · PV" value={count(visibleData?.totals?.pv)} /></Card></Col>
          <Col xs={12} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="独立访客 · UV" value={count(visibleData?.totals?.uv)} /></Card></Col>
          <Col xs={24} md={8}><Card className="analytics-stat-card" bordered={false}><Statistic title="平均每位访客浏览页数" value={visibleData?.totals?.uv ? (visibleData.totals.pv / visibleData.totals.uv).toFixed(2) : '0.00'} /></Card></Col>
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
