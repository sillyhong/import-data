# 独立补全模块接口

CommonJS，Node >=20.18.1；运行不依赖 Agent/MCP/模型。日期为 ISO UTC，源日期原样保存。运行见 [README](README.md)，交互见 [时序图](docs/sequences.md)。

## source / domain

`loadSources` 接受原始 JSON 数组或 samples 数组，或显式数字 ID 的 ImportGenius 只读查询；没有全库扫描。输入字段为 id（兼容 importgenius_id）、company_raw、address_raw、source_country、source_profile、source_most_recent_date、source_total_shipments、product_samples。normalizeSource 忽略预填官网、人员、社媒答案；ID 必须为数字字符串，--ids 最多 100 个。

[domain.js](domain.js) 的 `companyDomain(value)` 使用固定 psl 依赖返回可注册域名或 undefined，处理官网子域、co.uk 等后缀及私有托管后缀。它用于联系人查询，不改变站内爬取的同 host 边界；无法据此认定两个集团站点是一家公司。

## web.js

`createWebAdapter(config)` 返回 `{ search(query,context), readSearchAccount(context), fetchPage(url,context), close() }`。

- context：`{ beforeRequest: async ({kind,key,provider?,engine?,resourceType?}) => {}, signal, provider?, engine? }`。
- search 返回 `{provider,engine?,query,results:[{url,title,snippet}],status:'ok'|'restricted'|'not_configured',error?,diagnostics?}`。
- 默认 tiers：SerpAPI google/maxQueries=3 → bing/2 → duckduckgo/2；同 provider 的不同 engine 可分别配置。maxQueries 是逻辑模板上限，maxSearches 默认 24 是单家公司所有层的实际搜索请求上限。
- SerpAPI 由 context.engine 选择引擎（否则 Google），三个引擎都使用 q。Key 只放实际 HTTPS 请求，不进预算 key、缓存、结果或错误；所有 API 3xx 拒绝，不转发 Key。403/429/余额、Processing、非法结构、query/engine 不匹配及无关结果均明确 restricted。
- readSearchAccount 使用 account_check，不搜索公司；只返回 provider/status 和套餐/计数白名单：account_status、plan_id、plan_name、plan_monthly_price、searches_per_month、plan_searches_left、total_searches_left、extra_credits、this_month_usage、this_hour_searches、last_hour_searches、account_rate_limit_per_hour、plan_renewal_date。缺失字段为 null；不返回账户邮箱、ID、原始 URL 或 api_key，不推断免费套餐。
- fetchPage 返回 `{url,final_url,status,html,text?,method:'http'|'browser',access_status:'ok'|'thin'|'restricted'|'failed',error?,render_error?}`。
- 页面 HTTP/浏览器均做公网 URL、DNS 固定、端口、重定向与大小检查。薄页/部分网络失败可正常渲染，不绕 401/403/429、挑战或登录墙；独立 context 不加载个人 profile。
- 每次真正请求前等待 hook；预算、停止、租约/存储异常原样上抛。页面为 page，渲染正文为 render，资产 render/resourceType=asset 在 pipeline 映射 render_asset。旧公共搜索实验正文/goto 使用 search；pilot 不启用公共 HTML/RSS。
- config 使用 serpapiApiKey、searchProvider、searchTiers、requestTimeoutMs、browserEnabled/browserExecutable/maxPageBytes；旧显式 Brave 另读 braveApiKey。

## extractor / discovery

`extractPage(page)` 返回 url/title/text、emails、phones、socials、people、links。邮箱/电话来自 mailto/tel、JSON-LD 或可见正文的明确标签；过滤隐藏、脚本、日期、传真等误识别。人员邮箱/电话只从同卡关联，不将总机或部门邮箱附给任意个人。公开结果为 observed_public，电话 type=unknown、ownership_verified=false。

`buildQueries(source)` 生成有限名称/地址/来源国家模板，产品、供应商、提单不出站。rankCandidates 按规范 host 去重；每层最多三个候选。matchCompany 返回 status=confirmed/candidate/unresolved、score、reasons、matched_source_name?、resolved_country?；分数非概率，matched_source_name 不是纠正后的法定名称。

chooseLinks 提供联系/团队等候选，pipeline 同 host 队列最多两条链接边；跨 host 仅记录候选，不自动合并集团渠道。

## providers / prospeo

`createContactProvider(config)` 由 contactProvider 选择 prospeo（默认）、apollo 或 none。组合接口：

```js
{
  readAccount(context),
  searchPeople({ domain, company, limit }, context),
  enrichPerson(person, context),
  verifyEmail(email, context),
  close()
}
```

- 返回 status=ok/no_match/pending/restricted/not_configured，以及 people/person/verification、provider、request_id?、结构化 error?。
- Prospeo readAccount：GET account-information，kind=account_check、creditCost=0；返回 `{status,provider,account:{current_plan,remaining_credits,...白名单}}`，不传原始响应或账户身份信息。
- Prospeo Search：确认公司域名和岗位过滤，page=1，最多查看返回 25 条后选三人；采购优先，其次销售，去重 provider_id。kind=people_search、provider=prospeo、creditCost=1；输入中不包含贸易明细。
- enrich：需 Prospeo person_id、公司域名和两项揭示开关；发送 only_verified_mobile=true。kind=contact_enrich、creditCost=10；不自动重试或跟随重定向。
- normalizePerson 要求供应商主域或 other_websites 别名与确认域名相符，记录 provider_domain_matched/provider_alias_matched；可保留已关联公司主域的工作邮箱，排除私人邮箱。姓名/岗位缺失不猜。
- 人员为 provider_reported_unverified、employment_status=unconfirmed。供应商已揭示的 VERIFIED 手机可保存 `phone:{value,type:'mobile',provider_verification_status:'VERIFIED',ownership_verified:false,...}`；供应商 VERIFIED 工作邮箱不等于投递核验。
- config：prospeoApiKey、allowContactReveal、allowPhoneReveal；普通默认两开关关闭，pilot 显式开启。Apollo/Hunter 是保留的旧路径，pilot 关闭其付费/验证开关；没有 ZoomInfo 或联系人供应商 waterfall。
- 固定端点 HTTPS、超时/大小限制、maxRedirects=0；每次请求先等预算 hook。202、5xx、网络未知保留 request_uncertain，不能作无匹配。
- Prospeo 的 key 是 operation+输入哈希，不含 Key 或原始联系人详情；日志只用白名单状态码。

## budget guard

`createProviderGuard({config,store,web,contacts,signal,nowMs?,wait?})` 返回：

- preflight({includeContacts?})：默认三家 pilot 检查 SerpAPI/Prospeo 免费套餐；返回 `{ready,accounts,cash_budget_usd:0,automatically_purchase:false}`。账户响应短时缓存 60 秒。
- prepare(metadata)：检查套餐、余额、SerpAPI 小时余量与 Prospeo 请求间隔；不发搜索或揭示请求。
- reserve(metadata, operation)：使用 store.reserveBudget 原子预留累计及滚动限额。metadata 为 kind/provider/engine?/creditCost/key，operation 为 request_key、intent_key?、cache_key?、job_id?。

默认 scope=three-company-pilot，累计搜索 45、Prospeo 63 积分及 3 页；可显式上调最多 93 积分/每家三人。另有 SerpAPI 本地滚动小时 45，Prospeo 1.1 秒间隔、每操作 20/分钟及 50/滚动日。账户剩余优先于本地配置；免费资格不符即阻断，不升级/充值。预留按最坏成本，不因供应商 free/no_match 自动返还。

## store

`createStore({mode:'file'|'mysql',stateDir,mysqlSettings,leaseMs})`：

- init()：文件准备或 MySQL 显式 DDL；mysql run 不隐式建表，失败不回退。
- acquire(owner)/release(owner)/heartbeat(owner)：整批独占锁，默认 lease 120 秒；不是分布式多作业认领。
- getJob/putJob/listJobs：保存完整 job JSON、checkpoint、usage、pending_request。
- getCache/putCache(key,value,{ttlMs})：带有效期；正常搜索/验证 7 天，其余默认 1 天。
- reserveUsage({day,kind,key,limit}) → allowed/count/reused，原子 UTC 日请求额度。
- reserveBudget({key,nowMs,limits:[{bucket,amount,limit,windowMs?}],intentKey?,intent?}) → allowed/reused、拒绝 reason/retry_after_ms?；一次原子预留全部 bucket。无 windowMs 的 scope 额度累计，不按日期重置。
- getProviderIntent(intentKey)、settleProviderIntent(intentKey,{status,request_id?,nowMs})：稳定跨作业 pending/resolved 账本；settle 不退款。
- close() 释放资源；写操作要求持有 worker 锁。

文件 state.json 保存 jobs/cache/usage，供应商预算与 intent 也在同一状态；MySQL 复用 lead_enrichment_jobs/cache/usage 三表，预算账本放独立 usage 行，未新增 CRM 表。不复制/迁移账本会失去预算及重复购买保护。

## pipeline / CLI

推荐 `node cli.js check` 和 `node cli.js pilot`。doctor 只输出配置；check 仅账户读取，未就绪退出码2；pilot 要求双Key、SerpAPI层、最多三家。bridge 调同一pilot，只读固定.env的LEAD_字段，显式服务端环境优先，相对source/state按.env目录解析，客户端只允许空参数。通用worker不自动扩选来源。

runBatch 持有整批锁，阶段 discover_domain → resolve_company → extract_site → discover_people → validate → complete。checkpoint 保存 tier/query/history、候选与同 host site_queue；无候选、受限或身份未确认可进入下一搜索层。联系人缓存含 provider/domain，手机补全含 person_id；稳定未知手机意图以真实 person_id 和补全语义生成，不因域名变化被绕过。

Prospeo Search/Enrich、旧 Enrich/Verify 在请求前保存意图。结果未知时 partial；pending 优先于 refresh/来源/规则变化，不自动轮询或清理。PILOT_BUDGET_EXHAUSTED 与 PROVIDER_BALANCE_INSUFFICIENT 保存 partial/resume_requires_configuration；同指纹 worker 跳过，有效配置/凭据变化或 refresh 后再评估，仍不清 pending。

执行指纹包括搜索 provider/engine、cap/人数/scope、开关及单向凭据哈希，不保存原始 Key。缓存键包括规则版本、操作和输入哈希；没有 CLI replay。摘要 mode 固定 live，注入测试也相同，不能用来证明真实联网。

人员按同provider_id优先采购去重、恢复upsert。成功缓存仍按domain隔离，同人跨品牌domain可能再请求/预留10积分；全局person_id保护用于未确定的已发手机请求。新执行以job.previous_result保留一份信息最全历史快照，字段报告previous_result_available标记；report保留organization/primary_domain/company_match。

[report.js](report.js) 将公开渠道、采购/销售观察、供应商手机与缺失原因映射为字段报告。completed 只要求身份 confirmed 且有公开渠道；采购角色电话观察不等于已验证直拨，procurement_contact_verified 仍 false。status/export 包含历史作业，须核对规则/时间，不能把旧 QA 或固定响应当新 API 成功证据。
