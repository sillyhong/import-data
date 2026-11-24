# 客户补全整体流程

本文说明当前首版怎样从原始公司记录运行到补全结果，便于理解、排障和继续开发。运行命令及密钥配置见 [README](../README.md)，调用顺序见 [交互时序图](sequences.md)，新增能力见 [扩展指南](extending.md)，函数签名见 [模块接口](../contracts.md)。

本文按现有代码描述。历史方案中的全库增量选客、联系人多供应商换源、集团关系库和触达名单发布尚未全部实现，不能作为当前运行行为。

## 1. 系统边界

输入为原始公司名称、地址、来源国家标签及贸易摘要，输出为公司身份判断、候选官网、公开渠道、人员、字段证据、接口状态和作业进度。运行不依赖 Agent、MCP、模型或桌面浏览器会话。

| 当前能力 | 实际边界 |
|---|---|
| JSON / MySQL 来源 | 读取明确的文件或公司 ID；没有全库扫描、自动价值排序或入库事件订阅 |
| 定时执行 | `worker` 每隔 `pollMs` 重读同一来源并处理到期作业；不会自动扩大为每天 100 家 |
| 搜索 | 默认 SerpAPI Google 3 → Bing 2 → DuckDuckGo 2；按候选和身份结果降级，三引擎共享 45 次试跑总预算 |
| 官网抓取 | HTTP 优先，薄页/部分网络失败可转独立无头浏览器；访问限制不绕过 |
| 社媒 | 提取官网外链和 JSON-LD `sameAs`；没有逐个平台补搜所有账号 |
| 人员 | 默认 Prospeo 第一页域名/岗位搜索，最多三名候选；pilot 默认揭示每家两人手机，Free 余额优先 |
| 账户与积分 | 免费套餐预检，默认 63 积分，可显式上调 93；不自动付费、充值或切套餐 |
| 数据保存 | 作业、缓存、日预算、累计/滚动供应商预算和稳定请求意图；MySQL 复用三个结果表，未建 CRM |
| 下游动作 | 保存、查询与导出；没有发送邮件、私信、关注、加好友或自动发布机器人名单 |

## 2. 模块如何协作

```mermaid
flowchart TD
    CLI[独立 CLI 或常驻 worker] --> Execute[cli.execute]
    UI[现有任务页面] --> Bridge[任务控制器与运行器及 bridge]
    Bridge --> Execute
    Execute --> Config[config 配置与开关]
    Execute --> Guard[budget 免费账户预检]
    Guard --> Accounts[SerpAPI 与 Prospeo Account API]
    Execute --> Source[source 原始来源读取]
    Source --> Pipeline[pipeline 分阶段编排]
    Pipeline <--> Store[store 作业 缓存 日账本]
    Pipeline --> Guard
    Guard <--> Store
    Pipeline --> Discovery[discovery 查询与公司匹配规则]
    Pipeline --> Web[web 搜索与页面读取]
    Web --> Search[配置的有序搜索层级]
    Web --> Site[公开目标网站]
    Web --> Browser[独立无头浏览器]
    Pipeline --> Extractor[extractor 渠道与名片解析]
    Pipeline --> Contacts[providers 联系人适配器]
    Contacts --> Prospeo[Prospeo 岗位搜索和手机补全]
    Contacts -. 显式旧配置 .-> Apollo[Apollo 与 Hunter]
    Pipeline --> Result[结构化结果与证据]
    Result --> Export[status 或 export 或运行日志]
```

| 文件 | 职责 |
|---|---|
| [cli.js](../cli.js) | 解析命令，创建模块，处理信号、单批/轮询及导出 |
| [bridge.js](../bridge.js) | 固定三家公司映射为 pilot，只读固定 .env 的 LEAD_ 配置 |
| [config.js](../config.js) | 参数与环境配置、默认上限、显式数据库环境及脱敏自检 |
| [source.js](../source.js) | 原始字段标准化、ID 校验、只读查询、来源哈希 |
| [pipeline.js](../pipeline.js) | 阶段、缓存、预算、身份与渠道汇总、恢复策略 |
| [discovery.js](../discovery.js) | 查询模板、候选排序、名称地址匹配、浅层相关链接选择 |
| [web.js](../web.js) | 搜索、HTTP、重定向与公网检查、浏览器和资源边界 |
| [extractor.js](../extractor.js) | 邮箱、电话、社媒、结构化数据和具名人员卡片 |
| [providers.js](../providers.js) / [prospeo.js](../prospeo.js) | Prospeo factory、账户、岗位搜索与手机补全；保留显式 Apollo/Hunter 路径 |
| [budget.js](../budget.js) | Free 套餐、远端余额、本地累计/滚动限额和请求间隔 |
| [domain.js](../domain.js) | 用固定版本 Public Suffix List 将官网子域归一为联系人查询域名 |
| [report.js](../report.js) | 面向业务字段的覆盖与缺失摘要，区分总机、销售与采购人员电话观察 |
| [store.js](../store.js) | 文件/MySQL 存储、独占锁、缓存有效期与原子日账本 |

## 3. 两种启动方式

推荐独立链路为 `main → parseArguments → execute('pilot') → 账户预检 → loadSources → runBatch`。pilot 要求两个 Key、SerpAPI 搜索层，硬限三家公司，并显式开启 Prospeo 人员/手机揭示。`run` 为通用单批；`worker` 重读同一来源，不自动选新公司。来源读取在补全锁之前，MySQL 只读事务结束即关闭，不持有来源事务做采集。

任务页面的调用链为 `controller/tasks → task-runner → tasks/worker → bridge.runPilot → execute('pilot')`。任务 ID 为 `lead.enrich-pilot`，客户端只能提交空参数；来源、接口与预算由服务端配置，未指定来源时使用三个原始 ID。

bridge 自动只读固定 server/enrichment/.env 的 LEAD_ 字段，显式服务端环境覆盖文件；来源/状态相对路径按 .env 所在目录解析。它不会向任务页面输出 Key，也不要求页面重复配置。

两条路径共享同一业务代码。页面单批任务仍占用现有 `task-runner.activeRunId` 槽位；独立 CLI 不占该槽位。二者访问同一补全 store 时，都必须竞争补全 worker 独占锁。没有多公司并行调度，同一批公司逐个处理。

`doctor` 仅检查配置。`check` 调 Account API，白名单输出套餐/余额，不搜索公司或揭示联系人，非就绪退出码 2。pilot 预检 Free 套餐后才进入采集；预检不证明余额足够全批或字段必有结果。`init --store mysql` 才建结果表；文件模式自动准备状态目录。

## 4. 原始记录与对外发送范围

`source-file` 接受数组或带 `samples` 数组的对象；不用文件时必须指定数字 ID。标准化字段为：

| 字段 | 用途 |
|---|---|
| `id` | 原始公司 ID，兼容输入的 `importgenius_id` |
| `company_raw` | 原始名称；不覆盖为已经查到的品牌名 |
| `address_raw` | 原始地址；参与候选核对 |
| `source_country` | 贸易来源标签，不直接等于实际所在地 |
| `source_profile` | 原数据档案路径，不作为官网 |
| `source_most_recent_date` / `source_total_shipments` | 来源事实与变化检测 |
| `product_samples` | 最多十条产品描述留在本地 |

`normalizeSource` 不接收已知官网、人员或社媒答案作为发现起点。查询模板最多生成五条，各层 `maxQueries` 再截断；跨层的 `maxSearches` 约束实际搜索请求。重定向、正常 JavaScript 渲染和结果跳转解析可能使一次逻辑查询消耗多次请求，提高总上限不会凭空生成更多查询模板。

搜索只发送名称、地址片段和来源国家提示；产品、供应商、提单、贸易数量不参与。Prospeo 使用确认官网的可注册域名和岗位条件，再用 person_id 补全；不把贸易明细或个人姓名拼到搜索引擎。显式旧配置的 Hunter 接收待验证邮箱，pilot 关闭该验证。

## 5. 六个持久化阶段

```mermaid
flowchart LR
    D[discover_domain] --> R[resolve_company]
    R --> E[extract_site]
    E --> P[discover_people]
    P --> V[validate]
    V --> C[complete]
```

| 阶段 | 实际动作 | 保存的主要进度 |
|---|---|---|
| `discover_domain` | 按搜索层级执行有限模板；缓存优先；受限/未配置/无候选时进入下级；候选按规范 host 去重取前三个 | `tier_index`、`query_index`、`tier_history`、`search_results`、`candidates`、`search_diagnostics` |
| `resolve_company` | 读取候选页，以名称和地址规则匹配；不同 host 均确认且分差不足时降级 | `domain_index`、`pages`、`fetched_urls`、`domain_ambiguous` |
| `extract_site` | 以持久化队列展开联系/团队/地点页，最多两层；提取和去重渠道 | `site_queue`、`site_queue_index`、`pages`、`fetched_urls`、`result.channels`、`result.people` |
| `discover_people` | 仅 confirmed 后按域名请求 Prospeo 第一页，采购优先，保存最多三名候选；默认补全前两人手机 | `provider_status`、人员、稳定 provider intent 与必要的 `pending_request` |
| `validate` | 显式允许且身份确认后，最多验证三个邮箱；计算状态和覆盖字段 | `verifications`、`coverage`、`limitations` |
| `complete` | 保存结束时间、有效期或延后重试状态 | `finished_at`、`refresh_after`、`next_attempt_at` |

当前层候选读取后仍未确认公司，会继续下一搜索层；所有层结束后仍可保留全程最佳候选。站点队列只沿同 host 联系/团队/地点等相关链接扩展，深度最多两层，并受正文预算约束；跨 host 链接仅保留为候选，不把其渠道合并到当前公司，尚未建立集团关系实体。`website` 可以是候选页面 URL，须结合 `identity.status` 使用，不能只看非空值。

联系人查询域名通过 [domain.js](../domain.js) 与 psl 固定依赖处理，支持 co.uk 等公共后缀及私有托管后缀，不仅删除 www。Prospeo 依据公司主域或 other_websites 别名确认归属，分别记录 provider_domain_matched / provider_alias_matched；已关联公司主域的工作邮箱可保留，不据此核实任职。

Prospeo 通用调用需 allowContactReveal，手机号补全还需 allowPhoneReveal；pilot 将二者显式开启，关闭 Apollo 付费/Hunter 验证。旧 Apollo Search 有凭据即可调用，不能把其 Enrich 开关视为全接口禁用。

## 6. HTTP 与浏览器读取

先检查 URL、DNS 公网地址和允许端口，再走预算钩子，最后发请求；每次重定向重新检查。HTTP 可见文本少于 150 字且浏览器启用时转渲染；部分网络异常也可尝试渲染。不支持的 Content-Type、私网、不安全 URL、超大小响应不会转浏览器；401/403/429、挑战页等 `restricted` 直接保留受限状态，其他 HTTP 错误也直接返回失败。可接受的内容类型包含 HTML、纯文本及部分 XML 类型。

浏览器为程序创建的独立无头实例。其页面和子资源同样经过安全传输与预算钩子，屏蔽 POST、图片、媒体、字体和 WebSocket；每次渲染另有资源数与字节上限。`error` 和 `render_error` 分别保留 HTTP 与渲染原因。

人员邮箱必须来自同一人员卡片，不能将全页邮箱任意附给某个人。普通提取状态为 `observed_public`；是否归属于确认公司另存 `company_attribution`，渠道可达性不会因公开出现而升级。

## 7. 如何读作业、字段与存储

| 对象 | 主要内容 |
|---|---|
| `job` | `id/source_hash/policy_version/execution_profile/run_generation`、来源、阶段、状态、使用量和时间 |
| `checkpoint` | 查询位置、候选、已读取 URL、抽取页面等恢复材料 |
| `result.identity` | `confirmed/candidate/unresolved`、规则分和原因；分数不是概率 |
| `result.channels` | 邮箱、电话、社媒的值、来源及验证状态 |
| `result.people` | 官网名片或供应商人员；来源字段和验证程度可能不同 |
| `result.provider_status` | 搜索人员、补全、验证的接口状态；不等于 job 状态 |
| `result.evidence/search_diagnostics/limitations` | 来源、访问结果、搜索质量和缺失解释 |
| `result.coverage` | 字段覆盖摘要，不是销售机会或采购权限的承诺 |
| `pending_request` | 已预留并准备发出的付费请求意图、缓存键、可得的供应商请求 ID |
| `previous_result` | 新执行保留的一份信息最全历史快照；字段报告以 previous_result_available 标记，完整内容在 export |

`completed` 仅要求身份确认且至少一个公开渠道，不要求找齐采购员/手机/社媒。Prospeo 手机可标 type=mobile 与 provider_verification_status=VERIFIED，但 ownership_verified=false、employment_status=unconfirmed；公开电话仍 unknown。当前采购联系人核验固定 false，pilot 不做 Hunter 投递性验证。

文件模式将 `jobs/cache/usage` 存在 `state.json`，以原子重命名及 worker 锁保护。MySQL 对应 `lead_enrichment_jobs`、`lead_enrichment_cache`、`lead_enrichment_usage`，结构见 [迁移 SQL](../migrations/001_enrichment.sql)。没有完整 CRM 分表，也没有数据库故障后自动换文件存储。

`run` 返回本批 `jobs/skipped` 及起止时间；`status/export` 读取全部历史作业，不仅当前三个公司或最新版本。CLI `status` 与批次 `field_reports` 会列出公开渠道、具名采购/销售人员、采购角色电话观察及缺失原因；导出文件保留完整 job。外层进程正常结束、页面任务执行成功都不代表每家公司补全成功，须读取 job 与字段状态。

当前摘要的 `mode` 固定为 `live`，注入固定响应的测试也会得到同一值；没有 CLI replay 命令。不能用这个字段证明真实联网，验收记录须另行说明执行环境和网络证据。

## 8. 作业状态与恢复

`stage` 说明进度，`status` 说明调度结果，两者独立。例如 `stage=complete/status=retry_wait` 表示本次分析结束但需要后续重试。

| 状态 | 进入原因与后续 |
|---|---|
| `queued` | 新建，或取消后保留原阶段等待续跑 |
| `running` | 已取得 worker 锁，正在执行 |
| `completed` | 确认公司且有公开渠道；正常有效期 30 天 |
| `partial` | 部分结果、公司/试跑预算或余额到限、套餐拒绝或请求待核对；配置冻结和 pending 保护优先 |
| `unresolved` | 未形成可靠官网/身份；正常有效期 7 天 |
| `retry_wait` | 一般错误延后 60 秒；部分临时读取失败从头重试，等待时间按尝试数增加 |
| `budget_wait` | 日/滚动额度到限；有 retry_after_ms 时据此等待，否则通常延后 24 小时 |
| `failed` | 一般错误达到三次，进入 7 天冷却 |

临时搜索/页面失败且没有渠道时，尚未达到尝试上限的作业会转 `retry_wait`。并非所有接口错误都会抛异常；适配器返回的限制也可能只体现在 `provider_status/limitations`。worker 必须再次运行并读到到期作业，才会实际重试；时间字段本身不会启动进程。

取消时保存 `queued`、原阶段和 checkpoint；锁丢失或存储结构不兼容则明确中止。付费结果为 pending、网络不确定、请求中断或服务器错误时保留 `pending_request`，后续运行连 `--refresh` 也不能自动清掉它。当前没有自动轮询、回调对账或安全清理命令，需核对供应商结果后再受控恢复。

Prospeo `people_search` 和 `contact_enrich` 都保存跨作业稳定意图；同一 person_id 的手机补全不因官网域名或规则变化而解除未知请求。正常明确响应才 settle；不能直接删 pending 再购买。

人员在同一 provider_id 内优先保留采购角色并在恢复时 upsert；不是跨所有公司已成功购买过的全局免费缓存。成功缓存仍域名隔离，同人跨品牌域名可能再次请求/预留10积分；report 保留 organization/primary_domain/company_match 供核对。

`PILOT_BUDGET_EXHAUSTED / PROVIDER_BALANCE_INSUFFICIENT` 保存 partial 与 resume_requires_configuration。配置指纹不变时 worker 跳过，不用过期重试消耗额度；有效 cap/人数/凭据等配置变化或显式 refresh 后再评估，但已有 pending 仍优先禁止。提高 cap 不增加远端余额。

## 9. 缓存、代次与预算

- 作业键为 `source.id:sha256(标准来源):policyVersion`。标准来源事实变化产生另一作业，旧版本仍可查询。
- `execution_profile` 覆盖 provider/engine、人数、scope、cap、开关和单向凭据哈希，不保存密钥原文；换 Key 可触发重新评估，不能解除 pending。
- 缓存逻辑键为 `policyVersion:kind:sha256(输入)`。搜索和邮箱验证为 7 天，其余调用默认 1 天。仅可用网页及 `ok/no_match` 结果进入缓存；受限/未配置不缓存。
- 有效终态作业正常跳过。`--refresh` 绕过有效缓存和冷却并产生新 `run_generation`；已有付费不确定态仍优先阻断。
- 缓存未命中时先检查公司额度，再以 `job + run_generation + kind + 次数 + 输入哈希` 原子预留日额度，保存 job 使用量和必要的付费意图，最后才能请求。浏览器并发回调的预算检查串行化。
- 发送前另经 budget guard：检查 Free/远端余额，原子预留 scope 搜索 45、Prospeo 63（显式最多 93）、搜索页 3，以及滚动限速；累计 scope 没有日重置。默认最多两人/公司，候选缓存最多三人。预算保守按 1/10 积分预留，不是供应商实际账单。
- `page + render` 共用公司正文额度，日账本中 render 归 page；浏览器资产另计 `render_asset`。当前资产额度为每公司 150、每日 3000。
- 日额度按 UTC 日期分组，对应上海时间 08:00 切日；`budget_wait` 的 24 小时等待并不是自动等到下一个切日点。请求账本计调用意图，不是供应商实际现金账单。

## 10. 现有验证与阅读顺序

先看本页理解整体，再看 [时序图](sequences.md) 排查某一步为何未请求或未重试，最后按 [扩展指南](extending.md) 修改适配器、规则和阶段。

旧版已做独立程序测试及同主机迁移；公共搜索实测因 Google 超时、DDG 挑战和 Bing 无关结果覆盖为 0，见 [历史分层实测](../../../docs/qa/2026-10-31-lead-pilot/search-fallback-verification.md) 与 [初版验证](../../../docs/qa/2026-10-31-lead-pilot/implementation-verification.md)。当前新 API 需用户实际 Free Key 才能跑 check/pilot；固定响应通过、组件 URL 提取或单次浏览器观察均不能算三家端到端通过。命令见 [README](../README.md)。
