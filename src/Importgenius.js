
import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { Space, Select, Row, Col, Input, Button, Card, Typography, DatePicker, Tooltip, Alert, Drawer, Descriptions, Empty, Spin, Tag } from 'antd';
import { CalendarOutlined, DownOutlined, SearchOutlined, UpOutlined, ReloadOutlined, InfoCircleOutlined } from '@ant-design/icons';
import { message } from 'antd';
import { Link } from 'react-router-dom';
import dayjs from 'dayjs';
import 'moment/locale/zh-cn';
import datePickerLocale from 'antd/es/date-picker/locale/zh_CN';
import { getImportGenius, updateTargetById, getImportGeniusHsStatus, getImportGeniusHsCompany } from './API/importgenius';
import 'antd/dist/antd.min.css'
import './Importgenius.css';
import PageHeading from './PageHeading';
import DataPagination from './DataPagination';
import ResponsiveTable, { useMobileLayout } from './ResponsiveTable';


const HS_STATUSES = {
  unanalysed: ['未分析', 'default'], pending: ['等待分析', 'default'], processing: ['分析中', 'processing'],
  classified: ['已生成画像', 'blue'], partial: ['部分有候选', 'gold'], unknown: ['待补资料 / 未知', 'default'],
  no_data: ['无可用描述', 'default'], failed: ['分析失败', 'error'], stale: ['待更新 · 旧画像', 'warning'],
};
const HS_GRADES = { reported: ['原文可校验编码', 'green'], inferred: ['规则推断', 'blue'], candidate: ['待核对候选', 'gold'] };
const hsCount = value => value == null || value === '' ? '未知' : Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN') : String(value);
const hsDate = value => value && Number.isFinite(new Date(value).getTime()) ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }) : '未知';
function HsState({ status }) { const [label, color] = HS_STATUSES[status] || [status || '未分析', 'default']; return <Tag color={color}>{label}</Tag>; }
function HsGrade({ status }) { const [label, color] = HS_GRADES[status] || ['待核对候选', 'default']; return <Tag color={color}>{label}</Tag>; }
function hsOfficialUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && ['usitc.gov', 'hts.usitc.gov', 'www.usitc.gov', 'rulings.cbp.gov', 'www.cbp.gov'].includes(url.hostname) ? url.href : '';
  } catch (_) { return ''; }
}
function HsText({ value, empty = '未记录' }) {
  const values = Array.isArray(value) ? value : value == null || value === '' ? [] : [value];
  return values.length ? <div className="ig-hs-text">{values.map((item, index) => <div key={index}>{typeof item === 'string' || typeof item === 'number' ? String(item) : Object.entries(item || {}).map(([key, text]) => `${key}: ${typeof text === 'string' ? text : JSON.stringify(text)}`).join('；')}</div>)}</div> : <Typography.Text type="secondary">{empty}</Typography.Text>;
}
function HsCandidate({ item, releaseUrl }) {
  const code = item.hs6 || item.hs4 || item.hts10 || item.code;
  const url = hsOfficialUrl(item.referenceUrl || item.sourceUrl || item.officialUrl || releaseUrl);
  return <article className="ig-hs-candidate">
    <div className="ig-hs-candidate-heading"><Space wrap><Typography.Text strong>{code || '编码未确定'}</Typography.Text><HsGrade status={item.status} />{!item.hs6 && item.hs4 && <Tag>仅保留 HS4 范围候选</Tag>}{item.hts10 && <Tag>美国 HTS10：{item.hts10}</Tag>}{item.hts10s?.map(code10 => <Tag key={code10}>美国 HTS10：{code10}</Tag>)}</Space>{url && <a href={url} target="_blank" rel="noreferrer">官方定义 / 版本来源</a>}</div>
    <Descriptions column={1} size="small">
      <Descriptions.Item label="完整层级定义"><HsText value={item.fullDescription || item.definition || item.description} empty="未提供可展示定义；请核对官方版本。" /></Descriptions.Item>
      <Descriptions.Item label="支持理由"><HsText value={item.reasons || item.reason} empty="未提供足够理由，保留待核对。" /></Descriptions.Item>
      <Descriptions.Item label="仍缺属性"><HsText value={item.missingAttributes} empty="未列出缺失属性；不代表已经完成法律归类校验。" /></Descriptions.Item>
      {item.shipmentCount != null && <Descriptions.Item label="独立提单支持数">{hsCount(item.shipmentCount)}</Descriptions.Item>}
      {(item.lastSeen || item.latestDate) && <Descriptions.Item label="最近证据日期">{item.lastSeen || item.latestDate}</Descriptions.Item>}
      {item.score != null && <Descriptions.Item label="检索排序分值">{item.score} <Typography.Text type="secondary">（用于候选排序，不是正确概率）</Typography.Text></Descriptions.Item>}
    </Descriptions>
  </article>;
}

function HsReportedCodes({ items }) {
  return items?.length ? items.map((item, index) => <div className="ig-hs-reported" key={`${item.code || item.raw || index}-${index}`}>
    <Space wrap><Tag>{item.raw || item.code || '未识别编码'}</Tag><Typography.Text>原文标签：{item.label || '未注明'}</Typography.Text></Space>
    <div className="ig-hs-note">来源国别：{item.country || '未注明'} · 原始长度：{item.length ?? '未知'} · 来源：{item.sourcePath || '未记录'}</div>
    {item.validInCurrentReference === true && <Typography.Text type="secondary">可在当前参考版本查到；仍需核对国别、商品描述与适用条件。</Typography.Text>}
    {item.validInCurrentReference === false && <Typography.Text type="warning">当前参考版本未通过编码校验，原文线索保留供核对。</Typography.Text>}
    {item.issues?.length > 0 && <HsText value={item.issues} />}
  </div>) : <Typography.Text type="secondary">原文未找到可校验的编码标签 / 字段。</Typography.Text>;
}

function HsCompanyDetail({ detail }) {
  const profile = detail.profile;
  const codes = detail.codes || profile?.codes || [];
  return <>
    <Alert type="info" showIcon message="公司可对应多个商品编码，推断与原文编码分别保留。" description="画像用于客户筛选，不代表真实报关申报码。当前税则映射未验证历史申报生效性；资料不足的票据保留未知。" />
    <Descriptions className="ig-hs-profile-meta" column={1} size="small" bordered>
      <Descriptions.Item label="公司">{detail.company?.company || '未知'}（ID：{detail.company?.id}）</Descriptions.Item>
      <Descriptions.Item label="画像状态"><HsState status={profile?.status || 'unanalysed'} /></Descriptions.Item>
      <Descriptions.Item label="主要 HS6 候选">{profile?.primaryHs6 || '尚未确定'}</Descriptions.Item>
      <Descriptions.Item label="数据实际覆盖">已存提单 {hsCount(profile?.storedShipments)} · 有描述 {hsCount(profile?.describedShipments)} · <Tooltip title="没有任何六位 HS 候选的提单数，包含仅有 HS4 范围线索的提单；不等于尚未确认申报码的票数。">无 HS6 候选 {hsCount(profile?.unknownShipments)}</Tooltip>{(profile?.supportedShipments != null || profile?.candidateOnlyShipments != null) && <><br /><Tooltip title="原文编码或归类规则提供了支持，但不代表海关已确认该编码。">原码 / 规则支持 {hsCount(profile?.supportedShipments)}</Tooltip> · 仅候选 {hsCount(profile?.candidateOnlyShipments)}</>}<br />来源声明总票数 {hsCount(profile?.declaredTotalShipments ?? detail.company?.totalShipments)}；已存票数不等于全部历史货运。</Descriptions.Item>
      <Descriptions.Item label="官方税则版本">{profile?.releaseId || detail.release?.releaseId || '尚无活动版本'}</Descriptions.Item>
      <Descriptions.Item label="画像更新时间">{hsDate(profile?.updatedAt)}</Descriptions.Item>
      <Descriptions.Item label="规则版本">{profile?.classifierVersion || '未记录'}</Descriptions.Item>
      {(profile?.reasons || profile?.reason) && <Descriptions.Item label="覆盖与缺失原因"><HsText value={profile.reasons || profile.reason} /></Descriptions.Item>}
    </Descriptions>
    {profile?.status === 'stale' && <Alert type="warning" showIcon message="公司输入或分析版本已变化，下列为旧画像，需重新处理后再核对。" />}
    <h3>公司多编码画像</h3>{codes.length ? codes.map((item, index) => <HsCandidate key={`${item.hs6 || item.hs4 || item.code || index}-${item.status || ''}`} item={item} releaseUrl={detail.release?.sourceUrl} />) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无足够证据确定编码；未知记录仍然保留。" />}
    <div className="ig-hs-official-links"><a href={hsOfficialUrl(detail.release?.sourceUrl) || 'https://hts.usitc.gov/'} target="_blank" rel="noreferrer">打开 USITC 官方税则版本</a><a href="https://rulings.cbp.gov/" target="_blank" rel="noreferrer">到 CROSS 手动检索裁定</a></div>
    <p className="ig-hs-note">CROSS 入口供手动核查，本次结果未宣称已完成裁定验证。导出税则表不含全部类注、章注和解释资料。</p>
    {detail.release?.notes && <div className="ig-hs-notes"><Typography.Text strong>官方资料覆盖说明</Typography.Text><HsText value={detail.release.notes} /></div>}
    <h3>逐提单原文与归类证据</h3>{detail.assessments?.length ? detail.assessments.map((assessment, index) => <article className="ig-hs-evidence" key={assessment.evidenceId || index}>
      <div className="ig-hs-evidence-heading"><Typography.Text strong>{assessment.billOfLading ? `提单 ${assessment.billOfLading}` : assessment.shipmentKey || `证据 ${index + 1}`}</Typography.Text><Typography.Text type="secondary">到港：{assessment.arrivalDate || '未知'}</Typography.Text></div>
      <Descriptions column={1} size="small"><Descriptions.Item label="来源定位"><HsText value={assessment.sourcePaths} />{assessment.entryId && <div>来源记录 ID（EntryId）：{assessment.entryId}</div>}</Descriptions.Item><Descriptions.Item label="原始商品描述"><blockquote><HsText value={assessment.description} empty="该提单未存可用描述，不强行补码。" /></blockquote></Descriptions.Item><Descriptions.Item label="证据处理说明"><HsText value={assessment.reason} />{assessment.identityMethod && <div className="ig-hs-note">提单去重依据：{({ bol: '提单号', bill_of_lading: '提单号', entry: '来源记录 ID', entry_id: '来源记录 ID', fallback: '来源位置退化标识', index: '原数组位置退化标识' })[assessment.identityMethod] || assessment.identityMethod}</div>}</Descriptions.Item><Descriptions.Item label="原文编码线索"><HsReportedCodes items={assessment.reportedCodes} /></Descriptions.Item><Descriptions.Item label="缺失属性"><HsText value={assessment.missingAttributes} empty="未列出缺失属性；以各候选的说明为准。" /></Descriptions.Item></Descriptions>
      {assessment.mixedGoods && <Alert type="warning" showIcon message="本组描述包含混合商品，未可靠拆成商品行；请逐项核对候选，不按描述段落重复计票。" />}
      {assessment.candidates?.length ? assessment.candidates.map((item, candidateIndex) => <HsCandidate key={`${item.hs6 || item.hs4 || item.code || candidateIndex}-${candidateIndex}`} item={item} releaseUrl={detail.release?.sourceUrl} />) : <Typography.Text type="secondary">本票未形成可靠候选，保留未知。</Typography.Text>}
    </article>) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前公司尚无已分析证据，或存储中没有可用描述。" />}
  </>;
}

function Importgenius() {
  const { Text } = Typography;
  const Option = Select.Option;
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(false)
  const [queryError, setQueryError] = useState('');
  const [countryValue, setCountryValue] = useState('usa')
  const [productType, setProductType] = useState('shower door')
  const [isTarget, setIsTarget] = useState(null)
  const [keyword, setKeyword] = useState('')
  const [mostRecentRange, setMostRecentRange] = useState(null)
  const [createdRange, setCreatedRange] = useState(null)
  const [createdAtAvailable, setCreatedAtAvailable] = useState(null)
  const [hs6, setHs6] = useState('');
  const [hsStatus, setHsStatus] = useState('');
  const [hsOverview, setHsOverview] = useState(null);
  const [hsOverviewLoading, setHsOverviewLoading] = useState(false);
  const [hsOverviewError, setHsOverviewError] = useState('');
  const [hsCompany, setHsCompany] = useState(null);
  const [hsDetail, setHsDetail] = useState(null);
  const [hsDetailLoading, setHsDetailLoading] = useState(false);
  const [hsDetailError, setHsDetailError] = useState('');
  const [evidencePage, setEvidencePage] = useState(1);
  const [evidencePageSize, setEvidencePageSize] = useState(20);
  const mountedRef = useRef(true);
  const listRequestRef = useRef(0);
  const hsOverviewRequestRef = useRef(0);
  const hsDetailRequestRef = useRef(0);
  const hs6Invalid = Boolean(hs6.trim()) && !/^\d{6}$/.test(hs6.trim());
  const keywordInvalid = Boolean(keyword.trim()) && Array.from((keyword.match(/[\p{L}\p{N}]+/gu) || []).join('')).length < 2;
  const mobileLayout = useMobileLayout();
  const [timeFiltersOpen, setTimeFiltersOpen] = useState(false);
  const selectedTimeFilters = Number(Boolean(mostRecentRange?.[0] && mostRecentRange?.[1]))
    + Number(Boolean(createdRange?.[0] && createdRange?.[1]));

  const [messageApi, contextHolder] = message.useMessage();


  const [pageSize, setPageSize] = useState(20);
  const [pageIndex, setPageIndex] = useState(1);
  const [total, setTotal] = useState(0);
  const cursorByPageRef = useRef({ 1: null });
  const appliedFilterRef = useRef('');


  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; listRequestRef.current += 1; hsOverviewRequestRef.current += 1; hsDetailRequestRef.current += 1; };
  }, []);
  const loadHsOverview = useCallback(async () => {
    const request = ++hsOverviewRequestRef.current;
    setHsOverviewLoading(true);
    try {
      const result = await getImportGeniusHsStatus();
      if (mountedRef.current && request === hsOverviewRequestRef.current) { setHsOverview(result); setHsOverviewError(''); }
    } catch (error) {
      if (mountedRef.current && request === hsOverviewRequestRef.current) setHsOverviewError(error.message || 'HS 画像状态读取失败。');
    } finally {
      if (mountedRef.current && request === hsOverviewRequestRef.current) setHsOverviewLoading(false);
    }
  }, []);
  useEffect(() => { loadHsOverview(); }, [loadHsOverview]);
  const loadHsDetail = useCallback(async () => {
    if (!hsCompany) return;
    const request = ++hsDetailRequestRef.current;
    setHsDetailLoading(true);
    try {
      const result = await getImportGeniusHsCompany(hsCompany.id, { page: evidencePage, pageSize: evidencePageSize });
      if (mountedRef.current && request === hsDetailRequestRef.current) { setHsDetail(result); setHsDetailError(''); }
    } catch (error) {
      if (mountedRef.current && request === hsDetailRequestRef.current) setHsDetailError(error.message || '公司 HS 证据读取失败。');
    } finally {
      if (mountedRef.current && request === hsDetailRequestRef.current) setHsDetailLoading(false);
    }
  }, [hsCompany, evidencePage, evidencePageSize]);
  useEffect(() => { loadHsDetail(); return () => { hsDetailRequestRef.current += 1; }; }, [loadHsDetail]);
  const openHsDetail = row => {
    hsDetailRequestRef.current += 1;
    setHsDetail(null); setHsDetailError(''); setEvidencePage(1); setHsCompany({ id: row.id, company: row.company });
  };
  const closeHsDetail = () => { hsDetailRequestRef.current += 1; setHsCompany(null); setHsDetail(null); setHsDetailError(''); };

  const fetchData = useCallback(async (requestedPage = 1, requestedPageSize = pageSize, cursor) => {
    if (hs6Invalid || keywordInvalid) return;
    const request = ++listRequestRef.current;
    try {
      setLoading(true)
      const currentCountryValue = countryValue
      const currentProductType = productType
      // input输入的优先级最高 > curProductType
      const curKeyWord = keyword ? keyword : currentProductType

      const queryObj = {
        country: currentCountryValue,
        keyword: curKeyWord,
        page: requestedPage,
        pageSize: requestedPageSize,
        cursor,
        isTarget,
        hs6: hs6.trim(),
        hsStatus,
        mostRecentFrom: mostRecentRange?.[0]?.format('YYYY-MM-DD') || '',
        mostRecentTo: mostRecentRange?.[1]?.format('YYYY-MM-DD') || '',
        createdFrom: createdRange?.[0]?.format('YYYY-MM-DD') || '',
        createdTo: createdRange?.[1]?.format('YYYY-MM-DD') || '',
      }
      const queryKey = JSON.stringify([queryObj.country, queryObj.keyword, queryObj.isTarget, queryObj.mostRecentFrom, queryObj.mostRecentTo, queryObj.createdFrom, queryObj.createdTo, queryObj.hs6, queryObj.hsStatus]);
      if (appliedFilterRef.current && appliedFilterRef.current !== queryKey) {
        requestedPage = 1; queryObj.page = 1; queryObj.cursor = null;
        cursorByPageRef.current = { 1: null }; setPageIndex(1);
      }
      const result = await getImportGenius(queryObj)
      if (!mountedRef.current || request !== listRequestRef.current) return;
      appliedFilterRef.current = queryKey; setQueryError('');
      setData(result?.data || [])
      setTotal(Number(result?.total || 0))
      setPageIndex(Number(result?.page || requestedPage))
      setCreatedAtAvailable(result?.creationTimeAvailable !== false)
      if (result?.nextCursor) cursorByPageRef.current[requestedPage + 1] = result.nextCursor
      else delete cursorByPageRef.current[requestedPage + 1]
    } catch (error) {
      if (!mountedRef.current || request !== listRequestRef.current) return;
      setQueryError(error.message || '数据库查询未完成。');
      messageApi.open({
        type: 'error',
        content: error.message || '请求失败，请检查数据库和关键词索引。',
      });
    } finally {
      if (mountedRef.current && request === listRequestRef.current) setLoading(false)

    }
  }, [countryValue, productType, keyword, isTarget, mostRecentRange, createdRange, pageSize, hs6, hsStatus, hs6Invalid, keywordInvalid])

  useEffect(() => {
    fetchData(1, pageSize, null)
  }, [])

  const resetAndFetch = useCallback(() => {
    if (hs6Invalid || keywordInvalid) return;
    cursorByPageRef.current = { 1: null }
    setPageIndex(1)
    fetchData(1, pageSize, null)
  }, [fetchData, pageSize, hs6Invalid, keywordInvalid])

  const handleCountryValueChange = useCallback((value) => {
    setCountryValue(value)
  }, []);

  const handleProductTypeChange = useCallback((value) => {
    setProductType(value)
  }, []);


  const handleUpdateTarget = useCallback(async (updateValue, id) => {
    const res = await updateTargetById(id, updateValue)
    if (res.ok) {
      // 更新data
      const curData = data.map(item => {
        if (item.id === id) {
          item.isTarget = updateValue
        }
        return item
      })
      setData(curData)

    }
  }, [data])

  const handlePaginationChange = useCallback((page, nextPageSize) => {
    if (loading) return
    if (nextPageSize !== pageSize) {
      setPageSize(nextPageSize)
      cursorByPageRef.current = { 1: null }
      setPageIndex(1)
      fetchData(1, nextPageSize, null)
      return
    }
    setPageIndex(page)
    fetchData(page, pageSize, cursorByPageRef.current[page])
  }, [fetchData, loading, pageSize])


  const renderCountrySelect = useMemo(() => {
    return (
      <Select
        size="large"
        defaultValue={countryValue}
        style={{ width: '100%' }}
        onChange={handleCountryValueChange}
        allowClear
        options={[
          /* 北美 */
          { value: 'usa', label: '美国' },
          /* 亚洲 */
          { value: 'india', label: '印度' },
          { value: 'vietnam', label: '越南' },
          /* 欧洲 */
          /* 拉丁美洲 */
          { value: 'argentina', label: '阿根廷' },
          { value: 'chile', label: '智利' },
          { value: 'colombia', label: '哥伦比亚' },
          { value: 'costarica', label: '哥斯达黎加' },
          { value: 'ecuador', label: '厄瓜多尔' },
          { value: 'panama', label: '巴拿马' },
          { value: 'peru', label: '秘鲁' },
          { value: 'paraguay', label: '巴拉圭' },
          { value: 'uruguay', label: '乌拉圭' },
          { value: 'venezuela', label: '委内瑞拉' },
        ]}
      />
    )
  }, [handleCountryValueChange, countryValue])

  const renderProductType = useMemo(() => {
    return (
      <Select
        size="large"
        defaultValue={productType}
        style={{ width: '100%' }}
        allowClear
        onChange={handleProductTypeChange}
        options={[
          { value: 'glass door handles', label: 'glass door handles' },
          { value: 'shower door', label: 'shower door' },
          { value: 'shower hinges', label: 'shower hinges' },
        ]}
      />
    )
  }, [handleProductTypeChange, productType])

  const columns = [
    {
      title: 'id',
      dataIndex: 'id',
      key: 'id',
      fixed: true,
      width: 80,
    },
    {
      title: '最新进口日期',
      dataIndex: 'mostRecentDate',
      key: 'mostRecentDate',
      width: 132,
      render: (_, { mostRecentDate }) => {
        return <span>{dayjs(mostRecentDate).format('YYYY-MM-DD')}</span>
      },
      fixed: true,
      sorter: true
    },
    {
      title: '采购商',
      dataIndex: 'company',
      key: 'company',
      // responsive: ['md', 'sm'],
      width: 300,
      fixed: true,
      render: (_, { company, url }) => (
        <a target={'_blank'} href={`https://www.importgenius.com/${url}`} rel="noreferrer">{company}</a>
      )
    },
    {
      title: <Space>HS 商品画像<Tooltip title="公司可包含多种商品；主要编码是本次证据支持的主要候选，不是已核实报关申报码。"><InfoCircleOutlined aria-label="HS画像说明" /></Tooltip></Space>,
      key: 'hsProfile',
      dataIndex: 'hsProfile',
      width: 260,
      render: (_, row) => {
        const profile = row.hsProfile;
        const codes = Array.isArray(profile?.codes) ? profile.codes : [];
        return <div className="ig-hs-row-profile"><div><HsState status={profile?.status || 'unanalysed'} /></div><div className="ig-hs-row-primary">主要 HS6 候选：<strong>{profile?.primaryHs6 || '未确定'}</strong></div><Space size={[3, 5]} wrap>{codes.slice(0, 4).map((item, index) => <Tooltip key={`${item.hs6}-${index}`} title={item.description || HS_GRADES[item.status]?.[0] || '待核对候选'}><Tag color={HS_GRADES[item.status]?.[1]}>{item.hs6}</Tag></Tooltip>)}{codes.length > 4 && <Text type="secondary">另 {codes.length - 4} 个</Text>}</Space>{profile && <div className="ig-hs-note">已存 {hsCount(profile.storedShipments)} 票 · 有描述 {hsCount(profile.describedShipments)} 票</div>}<Button type="link" size="small" onClick={() => openHsDetail(row)}>查看多码与证据</Button></div>;
      },
    },
    {
      title: '目标客户',
      key: 'action',
      dataIndex: 'action',
      responsive: ['md', 'sm'],
      fixed: true,
      width: 120,
      render: (_, { isTarget, id }) => {
        return (
          <Space size="middle">
            {/* <div className='detail-text' onClick={handelDetailClick}>Detail</div> */}
            <Select placeholder="目标客户" onChange={(value) => { handleUpdateTarget(value, id) }} value={isTarget}>
              <Option value={0}>否</Option>
              <Option value={1}>是</Option>
              <Option value={2}>未开发</Option>
            </Select>
          </Space>
        )
      },
    },
    {
      title: '供应商',
      dataIndex: 'shipper_name',
      key: 'shipper_name',
      fixed: true,
      width: 400,
      // responsive: ['md', 'sm'],
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div style={{ wordBreak: 'break-all' }}>
            {
              shipments?.map((shipment, index) =>
                <div><a target={'_blank'} href={`https://www.importgenius.com/${shipment?.Shipper.link}`} rel="noreferrer">{`${index + 1}. ${shipment?.Shipper.name}`}</a></div>
              )
            }
          </div>
        )
      },
    },
    {
      title: '货品描述',
      key: 'product_desc',
      dataIndex: 'product_desc',
      responsive: ['md', 'sm'],
      width: 400,
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div style={{ wordBreak: 'break-all', width: 400 }}>
            {
              shipments?.map((shipment, index) =>
                <div>{`${index + 1}. ${shipment?.ProductDescription.join(',')}`}</div>
              )
            }
          </div>
        )
      },
    },
    {
      title: '数量',
      key: 'quantity',
      width: 95,
      dataIndex: 'quantity',
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div>
            {
              shipments.map((shipment, index) =>
                <div>{`${index + 1}. ${shipment?.Quantity ?? '-'}`}</div>
              )
            }
          </div>
        )
      },
    },
    {
      title: '数量单位',
      key: 'quantity_unit',
      dataIndex: 'quantity_unit',
      width: 80,
      // responsive: ['md', 'sm'],
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div>
            {
              shipments.map((shipment, index) =>
                <div>{`${shipment?.QuantityUnit ?? '-'}`}</div>
              )
            }
          </div>
        )
      },

    },
    {
      title: '重量',
      key: 'weight',
      dataIndex: 'weight',
      // responsive: ['md', 'sm'],
      width: 110,
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div>
            {
              shipments.map((shipment) =>
                <div>{`${shipment?.GrossWeightKgs}`} kg</div>
              )
            }
          </div>
        )
      },
    },
    {
      title: '原产国',
      key: 'country',
      dataIndex: 'country',
      responsive: ['md', 'sm'],
      sorter: true,

      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div>
            {
              shipments.map((shipment, index) =>
                <div>{`${shipment?.CountryOfOrigin}`}</div>
              )
            }
          </div>
        )
      },
    },
    {
      title: '提单',
      key: 'BillOfLading',
      dataIndex: 'BillOfLading',
      responsive: ['md', 'sm'],
      render: (_, { raw }) => {
        const shipments = raw?.shipments || []
        return (
          <div>
            {
              shipments.map((shipment) =>
                <div>{`${shipment?.BillOfLading}`}</div>
              )
            }
          </div>
        )
      },
    },
  ];
  return (
    <div className="data-page importgenius">
      {contextHolder}
      <PageHeading
        compact
        eyebrow="IMPORTGENIUS PROSPECTS"
        title="进口商与客户线索"
      />
      <Card className="ig-hs-overview" bordered={false} size="small">
        <div className="ig-hs-overview-heading"><div><Text strong>HS 商品画像</Text><Text type="secondary"> 官方税则版本与公司处理进度</Text></div><Space wrap><Button size="small" loading={hsOverviewLoading} icon={<ReloadOutlined aria-hidden="true" />} onClick={loadHsOverview}>刷新 HS 状态</Button><Link to="/app/tasks">任务中心</Link></Space></div>
        {hsOverviewError ? <Alert type="warning" showIcon message="HS 画像状态暂不可用，原公司列表仍可查询。" description={hsOverviewError} /> : hsOverview?.initialized === false ? <Alert type="info" showIcon message="HS 画像尚未初始化，旧公司列表显示为未分析。" description={<>到<Link to="/app/tasks">任务中心</Link>执行“同步官方税则”，准备版本和数据表，再执行“处理公司 HS 画像”（每次默认200家，可继续）。</>} /> : hsOverview ? <><div className="ig-hs-version">活动官方版本：<strong>{hsOverview.activeRelease?.releaseId || '尚未同步官方税则'}</strong>{hsOfficialUrl(hsOverview.activeRelease?.sourceUrl) && <a href={hsOfficialUrl(hsOverview.activeRelease.sourceUrl)} target="_blank" rel="noreferrer">官方版本来源</a>}</div><div className="ig-hs-counts">{[['公司总数', hsOverview.companies?.total], ['尚未分析', hsOverview.companies?.unanalysed], ['已生成画像', hsOverview.companies?.classified], ['部分有候选', hsOverview.companies?.partial], ['未知', hsOverview.companies?.unknown], ['无描述', hsOverview.companies?.no_data], ['待处理', hsOverview.companies?.pending], ['待更新', hsOverview.companies?.stale], ['失败', hsOverview.companies?.failed]].map(([label, value]) => <span key={label}>{label} <strong>{hsCount(value)}</strong></span>)}</div><p className="ig-hs-note">主键扫描：{!hsOverview.scan ? '尚未开始' : hsOverview.scan.complete ? '本轮扫描完成' : '尚未完成，可继续处理'}{hsOverview.scan && ` · 检查点 ${hsOverview.scan.cursorId} / ${hsOverview.scan.highWaterId}`}。队列：等待 {hsCount(hsOverview.queue?.pending)} · 执行中 {hsCount(hsOverview.queue?.running)} · 输入待重查 {hsCount(hsOverview.queue?.dirty)} · 失败 {hsCount(hsOverview.queue?.failed)}。范围以已存提单为准，不表示全部历史交易已归类。</p></> : hsOverviewLoading ? <Spin size="small" /> : <Text type="secondary">HS 状态尚未读取。</Text>}
      </Card>
      <Card className="filter-panel" bordered={false}>
        <Row className="filter-primary-row" gutter={[16, 6]} align="bottom">
          <Col xs={12} sm={6} xl={6}>
            <div className="filter-field"><Text className="filter-label">国家 / 地区</Text>{renderCountrySelect}</div>
          </Col>
          <Col xs={12} sm={6} xl={6}>
            <div className="filter-field"><Text className="filter-label">商品类别</Text>{renderProductType}</div>
          </Col>
          <Col xs={12} sm={6} xl={6}>
            <div className="filter-field">
              <Text className="filter-label">关键词</Text>
              <Input size="large" placeholder="公司名称或商品关键词" value={keyword} status={keywordInvalid ? 'error' : undefined} onChange={event => setKeyword(event.target.value)} allowClear aria-label="关键词" aria-invalid={keywordInvalid} />
              {keywordInvalid && <Text type="danger" role="alert">请输入至少两个字母或数字。</Text>}
            </div>
          </Col>
          <Col xs={12} sm={6} xl={6}>
            <div className="filter-field">
              <Text className="filter-label">目标客户状态</Text>
              <Select
                size="large"
                style={{ width: '100%' }}
                defaultValue={isTarget}
                onChange={(value) => {
                  setIsTarget(value)
                }}
                options={[
                  { value: null, label: '全部' },
                  { value: 2, label: '未开发' },
                  { value: 1, label: '是' },
                  { value: 0, label: '否' },
                ]}
              />
            </div>
          </Col>
        </Row>
        <Row className="ig-hs-filters" gutter={[16, 6]} align="bottom">
          <Col xs={12} sm={6} xl={6}><div className="filter-field"><Text className="filter-label">HS6 商品编码 <Tooltip title="只筛选6位字符串编码，保留前导零；公司可对应多个编码，候选仍需核对。"><InfoCircleOutlined aria-label="HS6筛选说明" /></Tooltip></Text><Input size="large" value={hs6} maxLength={6} inputMode="numeric" placeholder="6位编码，如 830241" allowClear status={hs6Invalid ? 'error' : undefined} onChange={event => setHs6(event.target.value)} aria-label="HS6商品编码" />{hs6Invalid && <Text type="danger" role="alert">请输入完整的6位数字。</Text>}</div></Col>
          <Col xs={12} sm={6} xl={6}><div className="filter-field"><Text className="filter-label">HS 画像状态</Text><Select size="large" style={{ width: '100%' }} value={hsStatus} onChange={setHsStatus} options={[{ value: '', label: '全部状态' }, ...Object.entries(HS_STATUSES).filter(([key]) => key !== 'processing').map(([value, [label]]) => ({ value, label }))]} aria-label="HS画像状态" /></div></Col>
          <Col xs={24} sm={12} xl={12}><p className="ig-hs-filter-note">编码用于客户筛选；“原文可校验”“规则推断”“待核对候选”分开保留，未知不强行补码。</p></Col>
        </Row>
        {mobileLayout && (
          <div className="ig-mobile-filter-actions">
            <Button
              className="ig-mobile-time-toggle"
              icon={<CalendarOutlined />}
              aria-expanded={timeFiltersOpen}
              aria-controls="ig-time-filter-fields"
              aria-label={`时间筛选${selectedTimeFilters ? `，已选 ${selectedTimeFilters} 项` : ''}`}
              onClick={() => setTimeFiltersOpen(open => !open)}
            >
              时间筛选
              {selectedTimeFilters > 0 && <span className="ig-time-filter-count">{selectedTimeFilters}</span>}
              {timeFiltersOpen ? <UpOutlined /> : <DownOutlined />}
            </Button>
            <Button className="filter-submit" disabled={hs6Invalid || keywordInvalid} onClick={resetAndFetch} size="large" type="primary" icon={<SearchOutlined />}>
              查询线索
            </Button>
          </div>
        )}
        {(!mobileLayout || timeFiltersOpen) && <Row id="ig-time-filter-fields" className="importgenius-date-filters" gutter={[16, 6]} align="bottom">
          <Col xs={24} sm={12} md={9} xl={9}>
            <div className="filter-field">
              <Text className="filter-label">最新进口日期</Text>
              <DatePicker.RangePicker
                dropdownClassName="ig-date-range-popup"
                size="large"
                locale={datePickerLocale}
                format="YYYY-MM-DD"
                placeholder={['开始日期', '结束日期']}
                value={mostRecentRange}
                onChange={setMostRecentRange}
                allowClear
              />
            </div>
          </Col>
          <Col xs={24} sm={12} md={9} xl={9}>
            <div className="filter-field">
              <Text className="filter-label">数据创建时间</Text>
              <Tooltip
                title={createdAtAvailable === false ? '数据库尚未添加创建时间字段，请先运行“盘点并补齐索引”任务。' : ''}
              >
                <span className="filter-picker-wrap">
                  <DatePicker.RangePicker
                    dropdownClassName="ig-date-range-popup"
                    size="large"
                    locale={datePickerLocale}
                    format="YYYY-MM-DD"
                    placeholder={createdAtAvailable === false ? ['字段待升级', '字段待升级'] : ['开始日期', '结束日期']}
                    value={createdRange}
                    onChange={setCreatedRange}
                    disabled={createdAtAvailable === false}
                    allowClear
                  />
                </span>
              </Tooltip>
            </div>
          </Col>
          {!mobileLayout && <Col xs={24} sm={24} md={6} xl={6}>
            <div className="filter-actions">
              <Button className="filter-submit" disabled={hs6Invalid || keywordInvalid} onClick={resetAndFetch} size="large" type="primary" icon={<SearchOutlined />}>
                查询线索
              </Button>
            </div>
          </Col>}
        </Row>}
      </Card>
      {queryError && <Alert className="ig-query-error" type="error" showIcon message={data ? '本次查询未完成，当前保留上次读取的列表。' : '本次查询未完成，尚未读取到公司列表。'} description={queryError} />}
      {
        data && <Card className="table-panel" bordered={false}>
          <div className="table-panel-heading">
            <div><Text strong>进口商档案</Text><Text type="secondary">供应商与提单明细</Text></div>
            <span className="result-count">共 {total.toLocaleString()} 条</span>
          </div>
          <ResponsiveTable
          mobileTitleKey="company"
          mobileSummaryKeys={['mostRecentDate', 'action', 'hsProfile']}
          mobilePreviewKeys={['shipper_name', 'product_desc']}
          mobileLabel="进口商"
          loading={loading}
          columns={columns}
          scroll={{ x: 3060 }}
          rowKey="id"
          dataSource={data}
          pagination={false}
          />
          <DataPagination
            current={pageIndex}
            pageSize={pageSize}
            total={total}
            onChange={handlePaginationChange}
            disabled={loading}
          />
        </Card>
      }
      <Drawer className="ig-hs-drawer" title={`${hsCompany?.company || '公司'} · HS 多编码与证据`} width="min(880px, 100vw)" open={Boolean(hsCompany)} onClose={closeHsDetail} destroyOnClose>
        {hsDetailError && <Alert type="error" showIcon message="公司 HS 证据读取失败" description={<>{hsDetailError}<div><Link to="/app/tasks">到任务中心查看初始化与处理任务</Link></div></>} action={<Button size="small" onClick={loadHsDetail}>重试</Button>} />}
        {hsDetailLoading && !hsDetail ? <Spin tip="读取公司画像和原文证据…" /> : hsDetail && <><HsCompanyDetail detail={hsDetail} /><DataPagination current={evidencePage} pageSize={evidencePageSize} total={Number(hsDetail.total || 0)} disabled={hsDetailLoading} onChange={(page, size) => { setHsDetail(null); setEvidencePage(size === evidencePageSize ? page : 1); setEvidencePageSize(size); }} /></>}
      </Drawer>
    </div >
  );
}

export default Importgenius;
