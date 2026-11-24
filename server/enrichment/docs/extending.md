# 客户补全模块扩展指南

本文说明独立补全程序目前可以接入什么、扩展时需要修改哪些文件，以及怎样验收。以当前代码为准；运行与环境配置见 [README](../README.md)，数据接口见 [contracts.md](../contracts.md)。示例只说明接口形状，不代表相应供应商已经接入。

## 1. 先明确当前边界

当前程序是规则驱动的单批流水线，不依赖 Agent 或大模型。`runBatch` 逐家公司、逐阶段执行，一次批次持有整个 store 的独占锁。文件模式与 MySQL 模式都不能通过增加 worker 数量获得并行吞吐。

| 能力 | 当前实现 | 扩展性质 |
|---|---|---|
| 搜索 | 默认 SerpAPI Google 3 → Bing 2 → DuckDuckGo 2；45 次试跑累计额度 | 已实现 engine 分层；同服务商不是厂商容灾，新服务仍需改 factory/guard |
| 网页读取 | HTTP；正文过薄或部分读取失败时尝试独立无头浏览器 | 可注入 `web`；新读取方式需保留请求边界 |
| 公司识别与页面解析 | 固定规则；候选按规范 host 去重，同 host 联系页展开至深度 2；可见正文邮箱与带标签电话提取 | 直接改代码，尚无规则插件注册表；跨 host 只记录候选 |
| 联系人 | 默认 Prospeo Free 账户、域名/岗位搜索、手机补全；默认两人63积分，显式三人93 | 可注入 contacts；旧 Apollo/Hunter 保留，没有 ZoomInfo/供应商 waterfall |
| 账户/积分 | Free 套餐、远端余额、累计/滚动额度、稳定 provider intent | 新供应商须扩展 budget.js 和原子账本，不仅增加 HTTP 接口 |
| 来源 | 原始 JSON 文件，或显式 ImportGenius 数字 ID | 没有自动全库扫描、价值排序、增量游标 |
| 结果存储 | 本地文件或 MySQL，作业 / 缓存 / 用量账本 | 可注入 `store`；没有分布式任务队列 |
| 异步供应商结果 | 保存不确定请求，防止重启后重复购买 | 没有自动 pending 轮询、回调处理或对账命令 |
| 系统集成 | 现有任务页面可触发三家公司单批任务；CLI 输出字段报告、采购/销售观察及缺失原因 | 没有自动发布到机器人名单，也没有邮件、私信或关注动作 |

`worker` 的循环会重新读取配置的同一文件或 ID 集合，并判断缓存、延期和过期作业。它不是每天自动选择 100 家新客户的调度器。

```mermaid
flowchart LR
    CLI[CLI / 三家公司 bridge] --> Source[来源读取]
    CLI --> Factory[配置与 factory]
    Factory --> Web[web 适配器]
    Factory --> Contacts[contacts 适配器]
    Factory --> Store[store 适配器]
    Source --> Pipeline[runBatch 固定阶段]
    Pipeline --> Web
    Pipeline --> Contacts
    Pipeline --> Store
    Pipeline --> Rules[discovery / extractor 静态规则]
    Pipeline -. 需新增发布阶段或独立消费者 .-> Publish[客户名单 / CRM]
    Source -. 需新增来源选择逻辑 .-> Increment[全库增量 / 价值排序]
```

## 2. 扩展入口与改动范围

| 目标 | 主要文件 | 同时检查 |
|---|---|---|
| 新搜索服务 | [web.js](../web.js)、[config.js](../config.js) | [budget.js](../budget.js)、[cli.js](../cli.js)、账户预检、engine 缓存/指纹、环境及容器 |
| ZoomInfo 等联系人服务 | [providers.js](../providers.js)、[prospeo.js](../prospeo.js)、[config.js](../config.js) | guard 价格/套餐/限速、人员归属、供应商缓存、稳定 intent、pending |
| 新语言、岗位和识别规则 | [discovery.js](../discovery.js)、[extractor.js](../extractor.js)、[providers.js](../providers.js) | 规则版本、固定样本、人员与渠道归属 |
| ImportYeti / CRM / 增量来源 | [source.js](../source.js)、[config.js](../config.js)、[cli.js](../cli.js) | 来源 ID 命名空间、hash、只读输入、游标与去重 |
| 新存储或多 worker | [store.js](../store.js)、[pipeline.js](../pipeline.js)、[migrations](../migrations/001_enrichment.sql) | 全局锁、单作业认领、原子预算、续租与失败恢复 |
| 结果发布或触达 | 新发布适配器；根据设计改 pipeline / CLI / 任务入口 | 发布幂等键、覆盖要求、联系历史与单独的发送规则 |
| 新流水线阶段 | [pipeline.js](../pipeline.js) | `STAGES`、阶段顺序、checkpoint、持久化兼容、作业版本和测试 |

[cli.js](../cli.js) 支持通过 `dependencies` 注入 `web`、`contacts`、`store`、`loadSources` 等，适合离线测试或自定义程序入口。直接调用 `runBatch({ sources, store, web, contacts, config, ... })` 也可替换这些依赖。但是，`discovery` / `extractor` 函数由 pipeline 静态导入，运行 CLI 时的 factory 也固定在代码中；目前没有只放入一个插件文件就自动注册的机制。

## 3. 所有适配器必须保留的约定

### 请求预算、停止与资源关闭

外部请求必须在发送前等待 `context.beforeRequest(...)` 成功。不能先发出请求再补记账，也不能在底层 HTTP 客户端内进行未记账的自动重试。

```js
// 接口示意：真实适配器还需实现请求和响应校验。
async function search(query, context = {}) {
  context.signal?.throwIfAborted();
  await context.beforeRequest?.({ kind: 'search', key: stableRequestKey(query) });
  return requestAndNormalize(query, { signal: context.signal });
}
```

当前请求类型为 search/page/render/people_search/contact_enrich/email_verify，以及账户预检 account_check；资产 render/resourceType=asset 在 pipeline 转为 render_asset。账户读取使用独立预检 context，不作为搜索/揭示积分。默认 SerpAPI 搜索不读取公共 HTML；旧实验 Google JS/goto 仍计 search。新增计费类型要同时扩展公司/日限额和 budget guard 的 provider、creditCost、滚动/累计 bucket；未登记类型不能直接发请求。

日请求按 UTC，目标页面 HTTP/渲染共用正文额度；maxQueries 限逻辑模板，maxSearches=24 限每家实际搜索。新增 guard 另检查 Free、真实余额、scope 搜索45/Prospeo默认63（显式93）/搜索页3和滚动速率，累计 scope 不按日期重置。每次实际尝试保守预留，命中缓存不消耗新请求；这是本地最坏成本积分，不是供应商最终账单。新付费方案须重新定义金额/积分、版本与对账，不复用免费 cap 伪装有付费授权。

预算拒绝和停止不能被伪装成“无结果”。沿用已有异常处理，将预算异常上抛；停止时传递 `AbortSignal`，让编排层保存 checkpoint。`close()` 要释放浏览器、连接等资源。供应商请求中止若可能已经计费，仍需保留不确定请求记录。

### 结果字段与状态

不同维度的状态必须分开：

| 维度 | 当前状态 / 字段 | 含义 |
|---|---|---|
| 公司身份 | `confirmed / candidate / unresolved` | 是否有足够证据把官网归于来源公司 |
| 搜索响应 | `ok / restricted / not_configured` | 数据源调用结果，不等于公司已找到 |
| 页面读取 | `ok / thin / restricted / failed` | 正文是否可用于提取 |
| 联系人接口 | `ok / no_match / pending / restricted / not_configured` | 接口处理结果，不等于任职与渠道已验证 |
| 官网字段 | `observed_public`、`company_attribution`、`verification: not_verified` | 本次观察到的公开资料及公司归属 |
| 供应商人员 | `provider_reported_unverified`、`employment_status: unconfirmed` | 供应商报告，现任仍待确认 |
| 邮箱验证 | `valid / invalid / accept_all / webmail / disposable / unknown / pending` | `valid` 才设置该验证记录的 `verified: true` |
| 电话 | 公开电话 type=unknown；Prospeo 已揭示 VERIFIED 可 type=mobile；ownership_verified=false | 供应商手机标签仍不等于本人接听或号码归属核验 |

新增供应商须明确字段映射；有号码不能推断采购经理手机。Prospeo 排除私人/免费邮箱，要求主域或 other_websites 与确认域名相符，别名归属单列 provider_alias_matched。域名规则由 [domain.js](../domain.js) 的 psl 处理，不能用最后两段字符串截取替代。官网公开邮箱仍作为公司渠道保存。

`completed` 当前表示公司身份确认且存在公开渠道，不要求找到采购员或邮箱验证通过。`coverage.procurement_contact_verified` 当前始终为 `false`。若未来新增任职核验，应定义证据、有效期和验收条件，再修改该字段的生成逻辑。

[report.js](../report.js) 已将原始结果映射为字段报告，由 `status` 与批次 `field_reports` 输出公开电话、社媒、采购/销售人员、岗位电话观察和缺失原因。新增业务字段时同时更新报告映射及测试；`procurement_phone_observations` 的 `role_phone_association_unverified` 不等于采购直拨验证。

### 密钥与数据边界

密钥从环境或部署系统注入，不能进入 source、job、cache、日志、导出或镜像。日志只使用允许的字段与结构化错误码，不输出完整 HTTP 错误对象。新增凭据同时更新 [publicConfig](../config.js) 和 `doctor`，只暴露是否已配置。

网页访问沿用 [web.js](../web.js) 的公共地址检查、DNS 固定、重定向检查、响应大小上限和浏览器资源拦截；不能为了支持新页面绕开它们。当前搜索只发送公司名称、地址与来源国家标签，产品描述、供应商与提单信息保留本地。新增来源字段不应自动拼入搜索或联系人请求。

状态与导出会包含公司、人员和公开联系渠道，备份与迁移应保留原有访问权限。该数据边界与 API 密钥脱敏是两件事。

## 4. 新增搜索源

当前 [web.js](../web.js) 支持默认 SerpAPI 和显式公共 HTML/RSS/Brave 实验路径；context.provider/engine 选择当前层，统一返回：

```js
{
  provider: 'new-search',
  engine: 'optional-engine',
  query,
  results: [{ url, title, snippet }],
  status: 'ok' // 或 restricted / not_configured
}
```

接入步骤：

1. 在 config 的 SEARCH_PROVIDERS 增枚举/凭据，web 增固定端点/映射；searchTiers 支持 provider/engine?/maxQueries。同一 provider 的不同 engine 是不同层，缓存和指纹必须区分。pilot 只允许 SerpAPI，扩供应商时不能悄悄放宽其套餐和预算约束。
2. 每次搜索、重定向和实际重试都经过预算 hook；凭据使用服务支持的安全认证方式，禁止写入缓存键或日志。
3. 校验结果结构、URL 和查询相关性。HTTP 200 但查询不匹配、返回挑战页或完全无关结果，不能记作正常发现。
4. 增 readSearchAccount/相应账户接口和 guard 套餐/余额校验，更新 doctor/check/pilot、执行指纹、环境模板及 Compose。doctor 仅配置存在性，不能代替 check。SerpAPI 的 api_key 位于 URL 参数，当前实现用脱敏 budgetKey 且禁止 API 重定向；新服务也必须防止凭据进日志/cache/error。
5. 使用固定响应验证，再对原始三家公司做独立程序实测；不把历史官网答案写进 fallback。

默认分层已是 serpapi/google:3 → serpapi/bing:2 → serpapi/duckduckgo:2，可用 JSON tiers 调整。无候选、restricted/not_configured 或候选身份未确认时进入下层，tier/query/history 持久化，发现与确认可回环。候选 host 去重最多三个，所有层共享公司、日与 pilot 累计/小时预算；预算、余额与停止不是换源理由。

继续扩展可增加来源健康统计、条件路由或查询生成规则，但必须保留当前缓存的供应商维度、逐层诊断和可恢复位置。搜索引擎 HTML 结构、会话和 JS 行为可能变化，新源需要受控真实试跑，不能仅凭配置就绪或固定响应测试声称可用。此处的搜索换源与下一节尚未实现的联系人供应商 waterfall 是两套能力。

## 5. 新增 ZoomInfo 等联系人供应商

createContactProvider 目前按 contactProvider 显式分支 prospeo/apollo/none，不是插件注册表；默认 Prospeo，verifyEmail 保留 Hunter 旧接口。新服务实现组合接口并补 factory：

```js
{
  readAccount: async (context) => accountResult,
  searchPeople: async ({ domain, company, limit }, context) => result,
  enrichPerson: async (person, context) => result,
  verifyEmail: async (email, context) => result,
  close: async () => {}
}
```

新增时应做到：

- 以已确认域名或供应商公司 ID 约束人员范围。pipeline 当前只在公司身份 `confirmed` 后调用人员搜索。
- 使用稳定的 `source_provider` 与 `provider_id`；跨供应商不能仅凭姓名合并。保存组织域名，供后续公司和任职核验。
- 每次搜索、补全、验证调用对应预算类型。新供应商的付费字段需要明确配置开关，未开启时不发请求。
- 保留 `pending`、`request_id` 和可重试错误码，不将暂未返回视为无匹配。请求返回 5xx、网络中断、进程退出或超时后，都要考虑请求已经被服务方执行。
- 联系人缓存目前已含 provider/domain，人员页固定 limit=3，手机含 person_id；新接口要保留供应商和语义版本。手机稳定 intent 必须以真实 person_id/请求语义生成，不能只用可变域名或 job ID；未知请求跨来源、规则、refresh 都需保护。
- 新账户读取只返回套餐/余额白名单；在 budget.js 加资格、最坏积分、间隔与滚动限额，并通过 store.reserveBudget 原子保存。缺账户权限、余额、套餐证据必须阻断，不自动购买或升级。
- 新增供应商配置与返回状态时，同步 CLI 诊断、数据契约和测试。

Prospeo Search 也消耗积分，已与 Enrich 一样在请求前保存跨作业 intent/pending。结果未知时 partial，refresh 不重复购买；无自动对账。累计 cap 或余额耗尽保存 resume_requires_configuration，同指纹 worker 跳过；有效配置/凭据变化或显式 refresh 才重新评估，pending 仍优先。

若要支持异步回调或轮询，需新增：请求 ID 持久化、供应商查询状态接口、幂等回调入口、超时 / 终态、对账记录，以及“确认终态后才解除阻塞”的事务流程。不要靠直接删除 `pending_request` 重跑。若要供应商 waterfall，还要定义切换条件、各方人员身份映射和总预算；当前没有这层调度。

## 6. 扩展岗位词典与页面解析

三组规则目前分别硬编码：

| 规则 | 文件 | 扩展示例 |
|---|---|---|
| 搜索查询、目录排除、国家、公司名 / 地址匹配、联系页排序 | [discovery.js](../discovery.js) | 新国家、多语言路径、名称转写、集团证据 |
| 人员职称、姓名判断、名片范围、正文邮箱/电话标签、社媒识别 | [extractor.js](../extractor.js) | 新语言姓名、岗位、平台域名与人员卡片结构 |
| 联系人岗位和优先级 | [prospeo.js](../prospeo.js)、旧 [providers.js](../providers.js) | 采购/供应链/Buyer 优先，销售单列；扩展同域归属与别名证据 |

扩展岗位时要同时检查官网解析和供应商查询。当前姓名规则要求 2—5 个词且以大写字母开头，对部分语言和姓名形式覆盖不足；只增加职称关键词不能解决姓名提取。

目前除链接及 JSON-LD 渠道外，还提取可见正文邮箱、明确中英文电话标签、相邻下一行号码和分机；过滤隐藏/脚本内容、日期、邮编/订单等无电话标签数字与传真。电话保留上下文、`unknown` 类型和未验证归属，不从 `Mobile` 或 `采购` 字样直接升级为手机或已验证采购电话。新增号码规则应同时提供正文、链接重复格式及误识别反例。

人员邮箱 / 电话只能从同一人员卡片关联。增加站点规则时要提供“相邻两人”“页面公共邮箱”“通用销售/采购邮箱”等反例，防止把公司总机或 `sales@ / purchasing@` 归给个人。新社媒平台要排除分享、登录和搜索链接；发现主页链接不代表已读取平台资料。

站内联系页已使用持久化 `site_queue / site_queue_index`，仅展开同 host、从搜索落地页最多两条链接边的候选；跨 host 集团链接只保存到 `site_external_candidates`，不主动访问。若增加深度、允许子域/集团站点或 sitemap，应同时扩展归属规则、队列去重、页面总预算及恢复测试，不能只放宽 URL 匹配。

若将规则改为外置 JSON / 词典，需加格式校验、固定规则版本和回放样本。不要增加针对三家试验公司的名称、域名或联系人答案的特判。

## 7. 新来源与自动增量选择

[source.js](../source.js) 目前接受原始公司字段，ID 必须为数字字符串，`--ids` 最多 100 个；数据库查询固定读 `importgenius` 表。输入中的既有官网或联系人答案不被当作发现结果。

增加 ImportYeti、CRM 或其他来源，可先将原始数据映射成相同结构，注入 `loadSources`。若要正式支持多来源，需要增加 `source_system` 和来源 ID 命名空间，并调整 `normalizeSource`、`parseIds`、`sourceHash`、作业 ID 与 bridge；仅给不同来源分配同一数字 ID 会使追溯含糊。

自动全库增量还需要实现：

1. 确定扫描游标（例如更新时间与唯一 ID 组合）、产品筛选及价值排序。
2. 持久化待处理来源，生成作业后再推进游标；失败重试不能丢掉公司，也不能无限重复入队。
3. 区分每日新公司配额、旧公司刷新配额和外部请求额度，避免用 `maxCompanies` 充当每日新客户额度。
4. 处理删除、合并、源记录更正与公司去重，保留原始来源映射。
5. 遵守来源只读边界；新增数据字段明确哪些仅用于本地筛选。

当前数据库来源读取与 MySQL 结果存储复用同一套数据库设置。若要将源库和结果库部署为不同实例或不同账号，需拆分配置和连接参数，不能仅在文档写两个连接地址。

## 8. 新存储与并发扩容

新 store 需要实现 [contracts.md](../contracts.md) 的作业、缓存、请求预留、锁和资源关闭接口。`reserveUsage` 必须原子执行检查与增加；同一请求意图幂等，新的实际尝试独立计数；存储不可用不能静默回退到空文件状态。

当前文件模式适用于单机本地目录，使用独占锁与原子重命名。MySQL 使用数据库级命名 `GET_LOCK`，整批独占；把 `replicas` 改成 2 会发生锁冲突，不会自动分担公司。

多 worker 需要先改架构：

- 用单作业认领、租约与 fencing token 替代整批锁，失去租约的 worker 不得继续写回。
- 将 checkpoint 更新、领取和重试转移纳入一致性约束，避免两人处理同一阶段。
- 所有 worker 共用原子请求预算和付费请求意图账本；分别使用文件目录会让每个 worker 获得独立额度，也无法防止重复购买。
- 控制每个数据源的并发与速率，浏览器也要有独立资源上限。
- 增加双 worker、失联、租约过期、旧 worker 写回、预算竞争和不确定付费请求恢复测试。

先保证三家公司正确性和可恢复性，再改变吞吐模型。MySQL 连接注入测试验证协议，不代表真实数据库的部署或多节点运行已经通过。

## 9. 发布客户名单与触达

结果只进 store/export；现有任务入口调用同一单批 pilot，不自动写机器人名单、改原联系状态或发消息。

发布可做成 `complete` 后的新阶段，也可由独立消费者读取可发布结果。建议先定义发布契约：公司 / 人员标识、来源作业 ID、字段状态、证据、版本与幂等键。发布时保留公司身份、任职和邮箱验证状态；不能因为作业 `completed` 就把所有人标成采购决策人。

新增阶段必须同步 `STAGES`、执行顺序、checkpoint 与兼容迁移。独立消费者则应保存发布回执和重试状态，重复消费不会创建重复联系人。联系人补全与实际发信 / 私信仍应使用独立动作和配置，避免部署补全程序时隐式启动触达。

## 10. 缓存、规则与持久化版本

- 作业 ID 当前为 `source.id + sourceHash + policyVersion`。来源变化生成不同作业；`POLICY_VERSION` 在 [config.js](../config.js) 定义。
- 缓存键为 policyVersion+kind+输入 hash；搜索含 provider/engine，联系人含 provider/domain/人员语义。provider intent 独立于普通缓存和规则版本，不能因缓存过期解除未知购买保护。
- 搜索缓存 7 天、页面与人员 / 补全默认 1 天、邮箱验证 7 天；只有页面读取 `ok`、接口 `ok / no_match` 缓存。`restricted / pending` 不作为正常缓存命中。
- 执行 fingerprint 含 provider/engine、人数、scope/cap、开关和单向 Key 哈希；换 Key 触发重评估但不消 pending。它不能替代岗位、姓名、解析、阈值和归一化规则版本。
- `--refresh` 绕过缓存和正常复用，实际请求消耗新额度，但不能清除待对账的付费请求。不要把 refresh 当成持久化 schema 迁移工具。
- 新执行保留一份 previous_result 信息最全历史快照，report 标记 previous_result_available；不得用新失败结果无声覆盖全部历史。成功联系人缓存仍 domain 隔离，同人跨品牌可能再消费；全局 person_id 保护只针对未知请求，若扩展成功结果跨域复用，需定义公司别名/任职证据和有效期。
- 当前文件 `STATE_VERSION = 1`，导出 `schema_version = 1`，MySQL 有显式初始化 DDL。破坏性结构变更应提供迁移 / 导入工具和备份恢复说明；新版不认识的阶段与状态会被拒绝。

迁移保留 checkpoint、缓存、用量和待对账请求，不能只复制最终客户字段。一次规则升级或供应商切换，也应保留历史证据及其观察时间。

## 11. 扩展验收清单

- [ ] 对应接口缺少凭据或被其开关禁用时，零外部请求，返回明确状态；Apollo Search 不受 Enrich 开关控制。
- [ ] 每次实际请求、重定向和重试均先通过预算；拒绝预算后无网络请求。
- [ ] Free 套餐、余额和累计/滚动预算拒绝时不付费；Search 积分和 Enrich 都原子保存 intent，scope 重启不重置。
- [ ] `AbortSignal` 能停止等待 / 请求；Enrich / Verify 中断、重启和结果不确定时保留意图，防止自动重复购买；Search 的实际重试仍计额度。
- [ ] 响应空值、202、429、5xx、格式变化、错误公司与打码姓名都有固定样本。
- [ ] 字段保留来源、观察时间、公司归属及验证状态；公共邮箱不误归人员。
- [ ] 缓存键区分数据源 / 供应商 / 规则，版本升级和旧状态迁移有验证。
- [ ] 日志、job、cache、导出和容器构建内容不包含凭据。
- [ ] 新适配器关闭后不留下浏览器或连接；公共 URL 边界继续生效。
- [ ] 在独立目录安装和独立进程运行；真实三家结果、费用及失败原因另行记录。
- [ ] 文档区分模拟测试、真实接口试跑和容器部署验证，不以一种结果替代另一种。

现有测试可直接作为扩展的回归入口：

| 测试 | 覆盖重点 |
|---|---|
| [web.test.js](../web.test.js) | 公共地址边界、重定向、搜索相关性、HTTP / 浏览器、预算与停止 |
| [serpapi.test.js](../serpapi.test.js) | 三 engine、API Key 脱敏、账户白名单、禁止重定向与错误状态 |
| [prospeo.test.js](../prospeo.test.js) | 免费账户、第一页岗位搜索、手机揭示、域名/别名归属与未知结果 |
| [budget.test.js](../budget.test.js) | Free 资格、余额、积分/滚动限速、请求前拒绝和取消 |
| [domain.test.js](../domain.test.js) | 官网子域、公共/私有后缀归一与不合法输入 |
| [discovery.test.js](../discovery.test.js) | 有限查询、官网候选、名称 / 地址核对、多候选链接 |
| [extractor.test.js](../extractor.test.js) | 渠道与结构化数据、正文标签电话、传真/日期/隐藏内容排除、同卡人员关联 |
| [providers.test.js](../providers.test.js) | 缺配置、付费开关、字段归一化、pending、预算和错误脱敏 |
| [store.test.js](../store.test.js) | 文件恢复、独占锁、缓存过期、原子用量、MySQL 协议 |
| [pipeline.test.js](../pipeline.test.js) | 原始来源到结果、跨层搜索、深度 2 队列、阶段恢复、预算延期、付费不确定保护与刷新 |
| [config.test.js](../config.test.js) | 参数校验、密钥隐藏、忽略输入中的研究答案 |
| [bridge.test.js](../bridge.test.js) | 固定三家入口、服务端配置、拒绝客户端扩张参数 |
| [report.test.js](../report.test.js) | 公开电话/社媒、岗位关联、字段缺失原因与未验证状态 |

以上自动测试使用注入响应，不证明供应商权限、实时命中率或计费已验证。新供应商上线前，单独记录受控真实试跑，继续保持当前三家公司范围，直到独立执行、恢复与迁移验收通过。
