# 三家公司 API 接入与试跑预算

服务资料核实日期：2026-10-31；实现说明更新于 2026-11-01。当前已接入 SerpAPI、Prospeo、Free 套餐预检和持久预算，运行是独立 Node 程序，不需要 Agent。适配器固定响应测试不是实际账户/三家结果；缺 Key 时不能真实运行。此前公共搜索三层复测仍为 0 覆盖，见 [历史试跑](../../../docs/qa/2026-10-31-lead-pilot/search-fallback-verification.md)，不能用旧 QA 证明新 API 成功。

## 1. 推荐组合

首轮采用 **SerpApi Free + Prospeo Free**，现金预算 **US$0**。先确认两个新账户实际获得所需 API 权限和积分；不绑付费套餐、不自动升级或充值，不为三家公司先购买年约。

| 用途 | 推荐 | 官方免费条件 | 本轮上限 |
|---|---|---|---|
| 公司官网、社媒及公开页面的搜索索引 | SerpApi Free | 250 次/月、50 次成功搜索/小时；支持多引擎 API | 45 次实际 API 搜索，最多 45 次/小时 |
| 域名＋岗位找人，揭示工作邮箱/手机 | Prospeo Free | 100 积分/月，有限 REST API；免费搜索/补全各自 1 请求/秒、50 次成功请求/滚动 24 小时 | 3 页人员搜索；默认 6 人/63 积分，上调 9 人/93 积分；余额优先 |
| 官网页面抓取 | 现有独立 Node / Chromium | 不另买网页抓取服务；占用自有运行环境资源 | 每家公司正文最多 15 次，仍保留资产与超时上限 |

依据：[SerpApi 定价](https://serpapi.com/pricing)、[官方免信用卡说明](https://serpapi.com/blog/how-to-scrape-google-maps-autocomplete/)、[Prospeo 免费账户及手机额度](https://help.prospeo.io/en/article/how-to-create-an-account-on-prospeo-for-free-5inxir/)、[API 限速](https://help.prospeo.io/en/article/api-rate-limits-19vqf50/)。免费资格和实际后台额度须开户后确认，不能保证任意邮箱、地区或新账户均获准。

## 2. 引擎降级与服务商备份

默认使用 SerpAPI 的 Google → Bing → DuckDuckGo，单家公司各层最多 3/2/2 条逻辑查询，所有公司与重跑共享同一 scope 的 45 次实际 API 搜索上限。分别有 [Google](https://serpapi.com/search-api)、[Bing](https://serpapi.com/bing-search-api)、[DuckDuckGo](https://serpapi.com/duckduckgo-search-api) 正式接口；provider 与 engine 都进入缓存键、执行指纹及层级历史。

这三个引擎仍经同一家服务商，不能算服务商故障隔离。若需要第二服务商，可增加 Serper 的 Google SERP 接口：开通提供 2,500 次免费查询、免信用卡；是开通试用额度，不应当作每月赠送。其最低充值包为 US$50 / 50,000 次，6 个月有效，税费另计；本轮不需要购买。Serper 为第三方搜索服务，不能写成 Google 官方 API。[Serper 官方价格与说明](https://serper.dev/)

当前已实现 `serpapi`，可在 `searchTiers` 配置 engine；尚未接入 Serper。`pilot` 只接受 SerpAPI 层，不自动回退公共 HTML。旧公共 `google-html/duckduckgo-html/bing-rss` 仍可显式用于实验，不能作为默认 API 成功的替代。

## 3. 联系人积分怎么算

Prospeo 人员搜索按有结果的页扣 1 积分，每页最多 25 人；搜索响应不揭示邮箱或手机。用确认公司域名和采购岗位筛选第一页，保存 `person_id`，再有选择地补全，不解锁整页全部人员。[Search Person API](https://prospeo.io/api-docs/search-person)

请求带手机的补全为 10 积分/人，包含可返回的工作邮箱；供应商没有结果不收费。适配器已设置 `only_verified_mobile=true`。本地请求前保守预留 10 积分，不因无结果或供应商 `free_enrichment` 自动返还；这不是实际账单。供应商的 `VERIFIED` 不等于我们已核实本人接听或当前采购任职。[Enrich Person API](https://prospeo.io/api-docs/enrich-person)

| 阶段 | 计算 | 累计积分上限 |
|---|---|---:|
| 三家公司各查一页人员 | 3 × 1 | 3 |
| 先每家公司补全最多两人 | 6 × 10 | 63 |
| 确有需要，再每家公司追加最多一人 | 3 × 10 | 93 |

保留 7 积分，不自动用于第二页、公司补全或其他操作。每家只请求一页，优先复用当前同域有效缓存；未知请求按 person_id 全局阻止重买，但成功缓存仍域名隔离，同人跨品牌域名可能再次预留10积分，不能声称全局只买一次。以上是积分上限，不保证找到6—9人或每家都有采购手机。

人员优先级：采购/采购经理、Buyer、Sourcing，再按公司特点选择相关岗位。销售人员作为单独入口保留；同一页的公司与任职信息要再次核对。公开总机、销售电话、供应商标记 mobile 和我们已验证的号码归属分别存放，不相互替代。

当前默认联系人适配器已为 Prospeo，支持账户余额、第一页域名/岗位搜索、最多三名候选和选定人员手机补全；Apollo/Hunter 作为显式旧接口保留。本轮 `pilot` 不调用 Hunter，工作邮箱仅保留供应商报告状态，不声称投递性验证。

## 4. 程序怎样控制免费额度

`node cli.js check` 读取账户白名单；SerpAPI 要求 Free 名称、月价 0、有效免费月配额和剩余数量，Prospeo 要求 `current_plan=FREE` 及有效剩余积分。套餐信息不足或响应受限时 fail closed。`ready` 表示账户检查通过，不代表余额足够整轮，或免费接口必有目标联系人。

`pilot` 再预检，且每次实际请求前重查可用余额、公司/每日请求限额和持久预算。账户检查短时缓存 60 秒；本地同时保留 SerpAPI 滚动 45 次/小时，Prospeo 请求间隔至少 1.1 秒、每种操作 20 次/分钟和 50 次/滚动日。短等待可自动等待；长时间的预算拒绝保存状态，不盲目重试。

`LEAD_BUDGET_SCOPE=three-company-pilot` 是跨重启累计预算，不按日期归零；本地账本必须保留。默认 `LEAD_MAX_PEOPLE=2`、`LEAD_PILOT_CREDIT_LIMIT=63`；上调为 3/93 时复用同一页候选和已有补全缓存，只为新增人员预留积分。账户实际剩余不足时不能用配置提高来绕过。

`PILOT_BUDGET_EXHAUSTED` 或 `PROVIDER_BALANCE_INSUFFICIENT` 保存部分结果及 `resume_requires_configuration`，同配置 worker 不会自动重试。调整有效配置/凭据或显式刷新才可恢复；未知的已发请求仍优先阻断。Prospeo Search 和 Enrich 均先持久化稳定人员/域名操作意图，202、5xx、网络不确定或重启后不自动重复购买；当前没有自动对账命令。

## 5. 为什么先不选其他联系人套餐

- Apollo 可作后续备选：工作邮箱免费账户有资格要求；原生补全每人最多 9 积分，9 人最多 81，实际获赠积分需账户核对。最新文档允许 `poll_only=true` 保存请求 ID 后取异步电话结果，可省去公网 webhook；当前代码尚未实现该链路。本轮关闭供应商 waterfall，避免采用其更高且不固定的计费。[API 积分](https://docs.apollo.io/docs/api-pricing)、[免费账户条件](https://docs.apollo.io/reference/people-enrichment)、[轮询接口](https://docs.apollo.io/reference/poll-webhook-result)
- ZoomInfo 的 API、电话字段权限和最低金额需要报价，无法按三条记录推导现金成本；本轮不优先采购。[价格说明](https://www.zoominfo.com/pricing)
- 现有 Brave 适配器也不直接作为默认落库备源；当前默认 FAQ 的返回数据保留条件与本项目搜索缓存不匹配，需要先确认适用许可。[官方 FAQ](https://api-dashboard.search.brave.com/documentation/resources/help-feedback)

## 6. 开户后执行顺序与验收

1. 用户开通两个免费账户，确认实际 API 权限、SerpApi 可用查询数及 Prospeo 可用积分。密钥仅放本机未提交配置，不发送到聊天。
2. 两个适配器、engine 配置、持久积分预留、账户限速及记录已实现；先运行 `doctor` 与 `check`，检查尚缺的配置及权限。
3. 用独立 `pilot` 从三家原始输入运行，先确认官网，再抓公开渠道、搜岗位、补全选定人员；不预填官网或人员答案，不需要 Agent 执行步骤。
4. 先跑每家最多两人，报告官网、公司邮箱/电话、社媒、具名销售/采购、供应商手机与缺失原因；有余额和明确需要时才扩到每家三人。
5. 官网发现目标为三家均可解释身份关系；具名采购和电话按实得逐家验收，缺失保留为未通过字段。真实业务覆盖通过前不扩大为每天 100 家。

遇到免费资格不符、`PLAN_REQUIRED`、余额不足或要求升级时停止相应操作。不会自动购买付费计划，也不会因为账户创建成功就把接口权限、覆盖率或电话质量写成已验证。

从 `server/enrichment` 目录执行；`.env.example` 已给出原始三家快照相对路径，真实 Key 只放未提交的 `.env`：

```sh
node cli.js doctor
node cli.js check
node cli.js pilot --output ./data/pilot-report.json
```

经人工读完两人结果、确认余额及有效缓存后，可用同一状态目录执行 `pilot --max-people 3 --credit-limit 93`。不注册重复账户、不换 scope/状态目录清预算、不自动开启付费供应商 waterfall。运行说明见 [README](../README.md)。
