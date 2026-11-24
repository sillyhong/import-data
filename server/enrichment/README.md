# 独立客户补全程序

普通 Node.js 程序；运行时不依赖 Agent、MCP、模型或个人浏览器会话。从原始 ImportGenius 记录自动搜索、核对官网、提取公开渠道、搜索岗位人员并补全选定人员的手机。默认接入 **SerpAPI Free + Prospeo Free**；缺少两个 Key 时不能真实试跑。

## 文档导航

| 文档 | 内容 |
|---|---|
| 本页 | 安装、空凭证配置、check/pilot、容器与迁移 |
| [整体流程](docs/workflow.md) | 模块、输入、六阶段、字段状态与恢复 |
| [交互时序图](docs/sequences.md) | 账户预检、引擎降级、预算与不确定请求 |
| [服务与三家预算](docs/services-and-pilot-budget.md) | Free 套餐、45 次搜索、63/93 积分及验收 |
| [模块接口](contracts.md) | web、contacts、guard、store 与 CLI |
| [扩展指南](docs/extending.md) | 新供应商、岗位、来源、并发及下游发布 |
| [本次 API 实施验证](../../docs/qa/2026-11-01-lead-api/implementation-verification.md) | 145 项测试、139 项独立目录测试；真实 API 试跑待密钥 |
| [历史独立程序验证](../../docs/qa/2026-10-31-lead-pilot/implementation-verification.md) | 初版测试与未通过的三家发现 |
| [历史公共搜索复测](../../docs/qa/2026-10-31-lead-pilot/search-fallback-verification.md) | 公共端点受限记录，不是新 API 成功证明 |

已实现 API 适配、Free 检查和持久预算。固定响应测试不证明新账户权限或真实三家覆盖；旧 QA 的 0 覆盖不会因代码更新而变成成功结果。

## 本机三家试跑

需要 Node.js >=20.18.1（建议 22）、npm、两个实际激活的免费账户。此目录有独立 package-lock，不依赖根项目 node_modules。

```sh
cd server/enrichment
npm ci --ignore-scripts
test -e .env || cp .env.example .env
```

在未提交的 .env 中填写 LEAD_SERPAPI_API_KEY、LEAD_PROSPEO_API_KEY，其余凭据保持空值。模板读取现有三家原始快照 ../../docs/qa/2026-10-31-lead-pilot/source-samples.json，从本目录运行时有效；部署可改为绝对路径。不要预填已查到的官网、人员或社媒答案。

```sh
node cli.js doctor
node cli.js check
node cli.js pilot --output ./data/pilot-report.json
node cli.js status
node cli.js export --output ./data/all-jobs.json
```

- doctor 仅检查配置存在性，不调用账户或搜索接口。
- check 只读取两个账户套餐与余额，不搜索公司、不揭示联系人；非就绪退出码为 2。
- pilot 要求两个 Key、所有搜索层为 SerpAPI、最多三家公司；先核对 Free 套餐，再采集。它启用 Prospeo 联系人/手机揭示，关闭 Apollo 付费补全和 Hunter 验证。
- 无 Key、套餐不能确认、非 Free、权限不足或余额不足时停止相应操作，不自动付费、充值、升级或转回公共搜索 HTML。

pilot 自行运行至结束，Agent 可以退出。CLI 退出码 0 只表示批次结束，官网、采购、销售、手机和社媒覆盖须逐字段读报告。

## 默认配置与预算

```dotenv
LEAD_SEARCH_TIERS='[{"provider":"serpapi","engine":"google","maxQueries":3},{"provider":"serpapi","engine":"bing","maxQueries":2},{"provider":"serpapi","engine":"duckduckgo","maxQueries":2}]'
LEAD_CONTACT_PROVIDER=prospeo
LEAD_BUDGET_SCOPE=three-company-pilot
LEAD_PILOT_SEARCH_LIMIT=45
LEAD_SERPAPI_HOURLY_LIMIT=45
LEAD_MAX_PEOPLE=2
LEAD_PILOT_CREDIT_LIMIT=63
```

Google → Bing → DuckDuckGo 每家逻辑查询上限 3/2/2；无候选、受限或身份未确认时降级。三引擎同属 SerpAPI，不是服务商容灾；provider/engine 均进入缓存与指纹。

| 上限 | 实际含义 |
|---|---|
| 45 次搜索 | 整个 budgetScope 累计实际请求，重启不清零；另检查本地滚动小时 45 次和账户剩余额度 |
| 每家 24 次搜索、模板正文 15 次 | .env.example 的请求上限；未配置时正文缺省为 8；目标网站重定向/渲染继续计次 |
| 3 页人员搜索 | 三家公司各一页，保守预留 1 积分/页；此时不揭示邮箱或手机 |
| 默认 63 积分 | 3 页 × 1 + 最多 6 人 × 10，每家优先两人 |
| 可上调至 93 积分 | 最多 9 人，仍以 Free 实际余额为准；不保证存在 9 人或手机 |

日请求上限不能替代累计积分与滚动小时预算。请求前按最坏成本原子预留，供应商无结果、free 或实际少扣时，本地预算不会自动返还。check 不扣搜索/人员揭示额度。

需要每家第三人时，保持同一状态目录和 scope，确认人员缓存与余额后执行：

```sh
node cli.js pilot --max-people 3 --credit-limit 93 --output ./data/pilot-three-people.json
```

人员搜索缓存固定保留最多三名候选，默认两人揭示后可在缓存有效期内追加。不要以 refresh、新状态目录或新 scope 代替追加；这些动作不增加账户额度，可能产生新请求。未确定的已发请求须先对账。

## 字段与数据边界

原始输入为数组或 samples 数组，字段包括 id（兼容 importgenius_id）、company_raw、address_raw、source_country、来源日期和贸易摘要。搜索只发送名称、地址片段及来源国家标签；产品、供应商、提单、贸易数量留在本地。来源标签不等于公司所在地。

官网 confirmed 后才按域名及岗位查询 Prospeo，采购/Buyer/Sourcing/供应链优先，销售另列。补全使用 person_id 与 only_verified_mobile=true，不猜姓名、邮箱或手机。供应商 VERIFIED/mobile 不等于本人接听或现任已验证，ownership_verified 仍为 false；公司域名不符时拒绝归属。

completed 仅指公司身份确认且存在公开渠道，不表示采购手机或所有社媒齐全。报告分别列总机、角色电话观察、供应商手机、来源及缺失原因。没有发邮件、私信、关注或发布名单动作。

目标网站读取保留公网 DNS 固定、重定向、大小和预算约束，不绕验证码/登录墙。浏览器须设置本机 LEAD_BROWSER_EXECUTABLE 或使用容器，不加载个人 profile。公共 google-html/bing-rss/duckduckgo-html 仅为显式实验路径，pilot 不接受这些层。

## Docker / Compose

在本目录配置 .env，密钥由环境传入，不写入镜像。Compose 默认只执行 check，真实搜索显式执行 pilot；来源只读挂载，状态存 named volume。

```sh
export LEAD_SOURCE_HOST_FILE="$PWD/../../docs/qa/2026-10-31-lead-pilot/source-samples.json"
docker compose build
docker compose run --rm enrichment doctor
docker compose run --rm enrichment check
docker compose run --rm enrichment pilot --output /data/pilot-report.json
docker compose run --rm enrichment status
docker compose run --rm enrichment export --output /data/all-jobs.json
```

容器来源为 /input/source.json，浏览器路径由 [Dockerfile](Dockerfile) 设置。静态配置检查不能称作容器构建/运行通过。

## MySQL、页面入口与迁移

MySQL 使用 LEAD_DB_*；仅显式 init --store mysql 创建 lead_enrichment_ 表，不改原贸易表。数据库失败不回退文件模式，pilot 仍最多三家。

```sh
node cli.js init --store mysql
LEAD_SOURCE_FILE= node cli.js pilot --store mysql --ids 273365,273707,236643
```

上例将 LEAD_SOURCE_FILE 临时置空，避免模板文件来源优先于 --ids；MySQL 读源与结果库目前共用连接配置。

[bridge](bridge.js) 将任务页 lead.enrich-pilot 映射为同一 pilot，拒绝客户端参数。它只读固定 server/enrichment/.env 的 LEAD_ 字段，服务端显式环境优先；文件内来源/状态相对路径按该目录解析，页面无需重复填写 Key。独立 CLI 不占页面 activeRunId，访问同一 store 仍竞争整批独占锁。通用 run/worker 不会每日自动选出 100 家，也不替代 pilot 的约束。

迁移先停原进程，再复制代码/镜像、原始来源及完整状态/数据库，重新注入凭据。预算、缓存、provider intent 一起迁移；不能只复制名单或启动两套独立账本。普通重启复用缓存与 checkpoint，refresh 不清预算或 pending，并以 previous_result 保留一份信息最全历史快照，报告显示 previous_result_available。Prospeo 未知手机请求由全局 person_id 意图保护；成功缓存仍按域名隔离，同人跨品牌域名可能再次请求并预留 10 积分。当前没有自动对账/轮询命令。

```sh
npm test
node cli.js doctor
```

测试使用固定响应。真实验收另记录三家字段覆盖、权限/余额、重跑、中断及迁移证据；业务覆盖未通过前不扩大规模。
