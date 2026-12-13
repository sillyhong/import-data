### 安装依赖

```bash
npm ci --include=dev
```

当前 Koa、路由等运行依赖仍列在 `devDependencies`，生产安装也需要保留这些依赖。先按下方说明准备 `config/` 中对应环境的配置，再启动服务。

### 启动 web 服务

1.  `npm run start`
2.  运行在 8080 端口
3.  访问 http://localhost:8080/app

### 启动 koa server

1. 本地数据库：`npm run server:dev`；生产数据库：`npm run server`
2. 运行在 8081 端口
3. 启动 koa server, 默认运行在 8081 端口, 尝试访问 `http://localhost:8081/american/shower-door/1.json`
4. 在 package.json 增加了代理，`"proxy": "http://localhost:8081`
5. 访问 `http://localhost:8080/american/shower-door/1.json` --> `http://localhost:8081/american/shower-door/1.json`

一次启动前后端可用 `npm run start:all:dev`（本地配置）或 `npm run start:all:prod`（生产配置）。两者都在 8080 启动 React 开发服务器，并在 8081 启动对应环境的 API，适合本机联调。

#### 访问来源与 IP 地域分析

`/app/analytics` 保存访问 IP 及其 HMAC 访客标识，并异步通过 DB-IP 免费 API 补充国家、省州和城市。后台启动后每 5 分钟最多查询一个待处理 IP，滚动 24 小时安全上限 450 次；IP 明细行也可手动立即查询。自动与手动查询共用配额和数据库锁，额度错误会暂停 24 小时并保留待查队列。DB-IP 免费 API 使用 HTTP，查询 IP 会发送给 DB-IP；地域结果是 IP 网络位置估算。页面保留 DB-IP 来源链接。

生产汇总数据继续使用 `TASK_CONTROL_TOKEN`；原始 IP 明细和手动查询使用 `IMPORTGENIUS_ANALYTICS_IP_TOKEN`。后者需写入 `config/.prod.importgenius`，长度至少 32 个字符，并在分析页输入。历史访问日志仍在服务器时，可执行 `TASK_ENV=production npm run analytics:backfill-ip` 回填旧事件的 IP；日志已轮转或删除后无法还原。

#### 手机浏览与导航收起

PC 默认保留原有展开侧栏和表格布局，可点击侧栏“工作空间”右侧的收起按钮完整隐藏导航，再通过“展开导航”恢复；PC 的收起状态保存在当前浏览器。小于 992px 时导航改为默认隐藏的抽屉，点击顶部菜单按钮打开，选择页面或点击关闭/遮罩后收起，不占用内容宽度。

小于 768px 时，进出口数据、TradeSNS、ImportGenius、ImportYeti 和任务日志改用紧凑卡片，优先展示公司、日期、状态及描述；“展开全部字段”显示完整字段和长文本，链接、目标客户设置、详情入口继续可用。手机分页保留每页条数、上一页/下一页和页码跳转，日期范围弹窗改为纵向展示。ImportGenius 时间条件默认折叠到“时间筛选”，折叠后保留已选日期并显示数量，查询按钮始终可见。筛选、任务参数和日志按窄屏调整；768px 及以上继续使用原表格，992px 及以上默认侧栏与原 PC 布局一致。

侧栏“任务执行”页面（`/app/tasks`）可启动 ImportGenius 抓取、入库和完整同步任务，也可控制 ImportGenius 周采集、ImportYeti 每 4 天全流程定时任务及手动采集、状态和导出。页面只提交固定任务 ID 与校验后的参数，不接受 shell 命令。生产任务操作保留页面确认，不要求控制令牌。

ImportGenius 新采集按 `importgenius/data/importer/<国家>/<上海日期>/<时间-唯一标识>/<页码>.json` 保存，同日多次执行也互不覆盖。任务页可选择“新建采集”或“续跑已有批次”；详情和入库必须选择来源批次，完整流程与周采集自动贯穿同一批次。`manifest.json` 保存列表、详情和入库进度；续跑不会刷新已保存列表，新批次重新抓取当前详情。旧平铺 JSON 以 `legacy` 继续处理。CLI 新采集需指定 `--pages`，续跑用 `--batch <批次ID>`，不选批次会创建新采集；历史快照不再支持 `--cleanup` 自动删除。详细目录、命令及兼容规则见 [ImportGenius 采集批次说明](importgenius/README.md#一键抓取与入库)。

任务页可选择已有批次后点击“删除选中批次”，在弹窗确认后永久删除该批次目录及其文件；已入库的数据和任务日志保留。删除期间使用 ImportGenius 数据库任务锁，运行中的任务会阻止删除；历史未分批数据 `legacy` 没有单独目录，不支持此操作。

#### ImportGenius 公司商品 HS 画像

`/app/importgenius` 支持按 HS 六位编码与画像状态筛选，并查看每家公司多个编码、独立提单支持数、原始描述及官方定义来源。任务中心先同步官方税则，再执行“分析公司商品 HS 编码（继续 200 家）”；重复执行继续扫描，CLI `npm run importgenius:hs:production -- classify --all` 可明确遍历全库。复用现有数据库配置，未知与待核对项保留，不把推断称为申报结果。命令、增量规则和覆盖限制见 [HS 画像说明](importgenius/hs/README.md)。

#### 采集定时任务

进入 `/app/tasks` → **定时任务**，分别启停以下两个计划；定时运行使用固定参数，不读取手动任务表单。

| 计划 | 执行时间（Asia/Shanghai） | 执行内容 |
| --- | --- | --- |
| ImportGenius 周采集 | 每周日 00:00 | 新批次列表 → shipment 详情 → MySQL 入库；生产为 13 个国家的第 1–10 页 |
| ImportYeti 每 4 天全流程采集 | 首次启用后第 4 天 00:00，此后每隔 4 天 | 准备数据表与索引 → 处理已有队列并补充到期旧档案 → 抓取档案、关系及可见提单并写入 MySQL → 输出数据概况 |

ImportYeti 计划固定单轮最多 100 个档案、关系深度 2、请求间隔 3000ms，重试普通失败，不自动重试受限目标。优先处理符合条件的已有队列，剩余额度用于重新排队至少 4 天未采集的已完成档案。首次使用需要先添加种子公司/供应商链接；空队列不会自动遍历整个网站。ImportInfo 补充可留空 URL 自动批量查找公司页，或填写 URL 只处理指定档案；它与 CSV 导出仍是独立任务，不自动加入此计划。也可通过 `npm run importyeti:production -- full-sync` 手动运行同一全流程。

生产首次启动自动启用 ImportYeti 计划，本地默认关闭。启停状态和下一次计划时间按环境保存在 `logs/tasks/schedulers/importyeti-every-four-days-production.json`（本地为 `-local.json`）；升级部署时需保留此目录。跨月、PM2/API 重启不会重新计算周期，停止后重启仍保持停止；重新启用沿用原计划，已过期时在下一次分钟检查后补执行一次，不逐轮重放停机期间的所有任务。间隔由保存的时间戳按 96 小时推进，不使用每月重置的 `*/4` 日期 Cron。

ImportYeti 到期时已有任务运行，会保留该轮到期时间，空闲后执行；同一轮等待只记录一次日志。与周日零点的 ImportGenius 同时到期时，优先启动周采集。跨实例数据库锁冲突时每 5 分钟重试。停止定时器只停止后续触发，已经运行的任务需在运行详情中单独终止。

计划会在启动 worker 前保存下一轮时间，避免重启重复触发同一轮。若 API 恰在保存后、worker 启动前异常退出，该轮可能未真正启动；重启后将其标为“已中断”，保留下一轮计划，可查看任务日志并手动补跑。状态文件损坏或无法保存时暂停 ImportYeti 定时器，并在页面显示错误。任务日志清理不会删除计划状态文件。生产 API 仍应保持单实例。

#### 客户开发任务（Facebook / Instagram / TikTok Web、Android / Gmail）

侧栏 **客户开发任务**（`/app/robot-tasks`）使用项目内 `my-robot/` 的固定任务入口，包含 **任务执行、优化分析、进度与名单** 三个标签。源码、名单快照、工具及依赖已合入本仓库的 npm workspace；`MY_ROBOT_ROOT` 不再参与目录解析。任务统一使用 worker、执行互斥和 `logs/tasks/` 脱敏日志，CLI 不启动海关采集定时器。

**MySQL 是当前名单和操作状态的唯一来源。** 复用当前 `TASK_ENV` 的 ImportGenius 数据库配置，在同库创建 `robot_` 表，无需填写另一组数据库参数。固定 JS / JSON 名单按文件哈希幂等导入，保留来源、重复身份合并结果和旧已处理标记；原文件不覆盖。首次读取也会准备缺失表并导入未处理过的文件，因此数据库账号需有相应权限。

`local` 只读取 `config/.env.importgenius`，`production` 只读取 `config/.prod.importgenius`，本地缺失时不会自动使用生产库。本次工作区检查中只有生产 ImportGenius 数据库配置有效；要操作现有库，需明确使用 `TASK_ENV=production`。如需独立本地库，先完成本地配置。机器人浏览器/设备的可选 `MY_ROBOT_*` 设置仍从对应的 `config/.env.robot` / `config/.prod.robot` 读取，进程变量优先；示例为 `config/.env.robot.example`。

在根目录安装后，可执行：

```bash
npm ci --include=dev
npm run robot:check                       # 依赖、固定命令与工具的静态检查
npm run robot:inspect -- --check           # 仅静态读取历史文件，不连接数据库或平台
TASK_ENV=production npm run robot:init     # 创建缺失表，按哈希导入固定名单，保留历史状态
TASK_ENV=production npm run robot:inspect  # 读取 MySQL 当前名单诊断，日志只输出数量
TASK_ENV=production npm run robot:export   # 导出名单、进度与操作历史到私有 JSON 报告
npm run run-fb -- --help                   # 原命令说明及预检参数
npm run run-fb -- --check --live            # 仅检查依赖与 Chrome 状态，不执行关注
npm run robot -- tool                      # 固定历史工具目录
```

原十二条命令保留：`run-email`、`run-email2`、`run-email3`、`run-fb`、`run-fb-chat`、`run-ig`、`run-ig-chat`、`run-tt`、`run-tt-chat`、`start-tt`、`appium`、`run-tt-app`。业务命令同样默认 `TASK_ENV=local`，使用生产库时需显式指定环境。命令、设备/Python 依赖和历史工具说明见 [my-robot README](my-robot/README.md) 与 [历史工具目录](my-robot/LEGACY-TOOLS.md)。

**进度与名单** 页面可以：

- 按平台、业务场景、邮件轮次、状态和关键词查看分页名单；TikTok Web 与 Android 独立统计。
- 查看来源、历史保护、最近原因，以及当次实际标题、正文、可核实的附件名、预约时间、尝试和事件。当前模板单独展示；旧数据缺少的正文和时间保持未知。
- 勾选名单后 **预览启动 / 预览重试**，或从旧运行 **预览继续任务**。预览固定范围和状态版本，确认后交给原执行器；已确认和历史保护项跳过。继续产生关联新运行，只继承原范围内未执行项。
- 对结果待核对的尝试，先到平台核实，再记录“已提交 / 未提交”及依据。结果不明时不会自动重发；身份有歧义的记录继续保护。
- 区分本次检查数、固定范围、提交上限、种子已处理和真实目标提交数。达到单次上限不等于整个名单已完成；关联候选总量未知时不显示虚构完成率。

生产客户明细的读取方式由 `config/.prod.importgenius` 中 `IMPORTGENIUS_ROBOT_READ_REQUIRE_TOKEN` 配置。本项目设为 `false`，打开“进度与名单”即由后端查询，无需填写读取令牌；设为 `true` 时只对客户资料读取要求令牌。生产任务操作不使用令牌。本地无需令牌。数据库不可用时显示错误，业务不会回退旧文件发送。名单工具默认预览；支持写入的工具显式 `--write` 后合并到已注册的 MySQL 名单，保留历史状态。`robot:export` 在同一只读一致性事务中导出机器人业务快照，包含联系人与关联目标、来源和导入记录、场景状态、运行范围、逐条尝试及事件，同时保留兼容的名单结构。它是业务 JSON 快照，不包含 MySQL 用户权限或其他模块数据；部署时仍需保留任务日志。

Web 任务依赖已登录的专用 Chrome 与调试会话，关注、添加好友、私信与预约邮件会影响真实账号。macOS 可手动启动：

```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --remote-debugging-port=9222 \
  --user-data-dir="$HOME/Library/Application Support/my-robot/Chrome"
```

Chrome 136 起，远程调试需要非默认用户数据目录，见 [Chrome 官方说明](https://developer.chrome.com/blog/remote-debugging-port)。如调试地址不同，设置 `MY_ROBOT_DEBUGGER_ADDRESS`；脚本通过 Selenium `debuggerAddress()` 连接，不会自动登录。数据库名单诊断不要求浏览器。Android 可连接已有 Appium 或使用一键准备流程，仍需要 Java、Android SDK 和已登录 TikTok 的设备。

Gmail 首轮/第二轮/第三轮最多确认预约 20/50/20 封；Facebook/Instagram/TikTok Web 私信上限为 30/25/25 条。逐条“已确认”只表示观察到平台提交证据，不代表已读、客户回复或邮件送达；终止不会撤销已发生动作。真实页面选择器、ChromeDriver 和设备兼容性仍需实际环境小批次核验。原 Appium 版本为 1.22.3，安装自带旧 Chromedriver 不代表适配当前浏览器。

#### 任务执行日志

任务页手动执行与定时触发统一记录到项目根目录的 `logs/tasks/`（首次执行自动创建，已忽略 Git）。每次执行对应两个文件，以上海日期和 UUID 命名；原 `logs/scheduler/` 的历史保持原位，仍可查询和清理。

- `.json`：任务 ID/名称、触发方式（手动/定时）、环境、计划 ID、Cron 或间隔天数（定时任务）、时区、触发/开始/结束时间、完整生效参数、运行 ID、状态、耗时、退出码及错误信息。
- `.jsonl`：带时间和 stdout/stderr 标记的完整输出，页面日志尾部的截断不影响文件内容。

任务管理器统一采集各业务脚本的 stdout/stderr，并补充开始、结束、超时及终止过程日志。只读任务与日志清理任务同样记录；stderr 输出本身不代表任务失败，结果以退出状态为准。运行冲突而跳过、启动失败、执行失败和手动终止也保留记录。初始日志写入失败时不启动该次任务，并报告错误。此前未保存的手动运行历史无法补回；服务异常退出时，未结束的文件保留当时状态，不会推断为成功。

侧栏 **任务日志**（`/app/task-logs`，兼容原 `/app/scheduler-logs` 地址）读取两处固定目录，服务重启后仍可查询。支持按触发方式、分类、状态、上海时区的触发日期和关键词筛选；“更多筛选”提供具体任务、环境、国家和运行 ID。旧定时记录没有触发方式字段时按“定时”显示。列表默认按最新触发时间排序，使用显示准确总条数、页数、每页条数及跳页的标准分页。列表关键词只匹配任务、ID、参数和错误等元数据，不扫描完整输出。

点击记录详情可查看完整参数、执行时间及错误，并按 stdout/stderr 和输出关键词分批加载完整日志。目录为空时展示空状态；格式损坏或不受支持的记录会跳过，并提示数量，不补造历史数据。

在 `/app/tasks` → **日志管理** → **任务日志** 卡中填写保留天数后“执行清理”。默认保留 30 天，以执行结束时间判断；`0` 清理两处目录全部已结束记录。清理仅作用于固定目录中的成对日志文件，运行中的记录（包括本次清理任务）、未知文件及符号链接均保留。生产执行保留页面确认，不校验任务令牌；“查看历史日志”进入日志查询栏目，“查看清理日志”展示本次清理任务的输出。每张任务卡也可通过“历史详情”查看该次执行的持久化记录。

#### 数据库配置与运行环境

两套数据源统一读取项目根目录的 `config/`，由显式的 `TASK_ENV=local` 或 `TASK_ENV=production` 选择配置。路径相对于项目固定，不随启动目录变化；项目根目录旧的 `.env.importgenius` / `.env.importyeti` 不再加载，也不会跨环境回退。

| 数据源 | 本地配置（local） | 生产配置（production） | 新配置的变量前缀 |
| --- | --- | --- | --- |
| ImportGenius | `config/.env.importgenius` | `config/.prod.importgenius` | `IMPORTGENIUS_LOCAL_DB_*` / `IMPORTGENIUS_PRODUCTION_DB_*` |
| ImportYeti | `config/.env.importyeti` | `config/.prod.importyeti` | `IMPORTYETI_LOCAL_DB_*` / `IMPORTYETI_PRODUCTION_DB_*` |

现有四份配置直接维护。新建配置时，按上表文件名与标准前缀填写 `HOST`、`PORT`、`USER`、`PASSWORD`、`NAME`。生产 ImportGenius 可参考本次提供的样例，以下 `cp -n` 不覆盖已有文件：

```bash
cp -n config/.prod.importgenius.example config/.prod.importgenius
```

数据库连接字段优先级为：外部进程环境中的当前环境标准变量 → 所选文件的标准变量 → 所选文件的旧键名别名。旧的 `IMPORTYETI_DB_*`、`IMPORTGENIUS_DB_*` 或生产文件内的 `*_LOCAL_DB_*` 可继续识别；兼容仅限本次选中的文件，生产不会使用进程环境中的 `*_LOCAL_DB_*`。新配置使用上表标准前缀，密码含 `#` 时用引号包住，例如 `PASSWORD="replace#this"`。

```bash
# 本地：脚本设置 TASK_ENV=local
npm run server:dev

# 生产：脚本设置 TASK_ENV=production、NODE_ENV=production
npm run server

# 生产 ImportYeti CLI：固定使用生产配置
npm run importyeti:production -- status
```

当 `IMPORTGENIUS_ROBOT_READ_REQUIRE_TOKEN=true` 时，生产 API 从 `config/.prod.importgenius` 读取可选的 `TASK_CONTROL_TOKEN`，仅保护客户资料读取接口。该令牌不参与任务启动、终止或定时器控制。

也可通过外部环境注入当前环境的标准数据库变量；即使生产数据库配置文件不存在，只要外部标准连接配置齐全，仍可运行。未知 `TASK_ENV` 或缺失必要连接配置会明确报错。数据库配置读取不会把文件中的键批量写入 `process.env`。四个真实配置文件已忽略 Git，详细字段与兼容规则见 [config/README.md](config/README.md)。

修改数据库配置后重启后端，CLI 任务需重新运行；已经建立的连接池不会热切换数据库。

生产 API 保持单实例运行：启动后启用 ImportGenius 周日 00:00 采集，并加载 ImportYeti 每 4 天计划及其持久化启停状态（首次默认启用）；时区统一为 Asia/Shanghai。MySQL named lock 会阻止不同服务实例同时运行同一数据源的任务。计划细节与日志持久化方式见上节。

ImportGenius / ImportYeti 的功能目录和数据库初始化说明分别见 [ImportGenius README](importgenius/README.md) 与 [ImportYeti README](importyeti/README.md)。ImportGenius 初始化与升级 SQL 统一位于 `importgenius/database/init.sql`；旧库可通过任务页补索引并回填搜索侧表。

### 海关数据

搜索 goole 标签页 -- 外贸海关数据 -- [料神外贸数据](https://data.imiker.com/#left_top)

#### fetchShipments

2024-05-21 usa 1801
2024-05-21 argentina 406
2024-05-21 chile 200
2024-05-21 colombia 201
2024-09-22 uruguay 126(TO BE DONE)

#### 插入数据库

**local 数据库**
2024-05-03 usa 已经插入 700
2024-05-06 usa 已经插入 1000
2024-05-08 usa 已经插入 1400
2024-05-11 usa 已经插入 1801
2024-05-21 argentina 已经插入 406
2024-09-22 panama 已经插入 201

**cloud 数据库**
2024-05-21 usa 已经插入 1801
2024-05-21 argentina 已经插入 406
2024-05-21 chile 已经插入 200
2024-05-21 colombia 已经插入 201
2024-05-21 india 已经插入 326
2024-09-22 panama 已经插入 201
2025-12-07 use 插入截止时间2024-09-22
2025-12-07 chile india colombia panama删除文件夹

### ImportYeti（公开页面采集）

采集器写入单独的 MySQL `iy_*` 表，不读取或修改 ImportGenius 的数据库配置。它从公司/供应商公开 profile 页面提取页面可见的近期提单、实体关系、HTS Code 和国家汇总，并从已发现的 profile 关系继续扩展。

```bash
# 在 config/.env.importyeti 填写 IMPORTYETI_LOCAL_DB_* 后：
npm run importyeti:init
npm run importyeti -- seed https://www.importyeti.com/company/wal-mart
npm run importyeti:crawl -- --max-targets 100 --max-depth 2
npm run importyeti:status
npm run importyeti:export -- --out exports/importyeti-shipments.csv
```

也可以准备一个每行一个 ImportYeti profile URL 的文本/CSV 文件，再运行 `npm run importyeti -- seed --file targets.csv`。

如需从可公开访问的 ImportInfo 公司页补充匹配提单的港口、货品描述、重量和国家，可在 `/app/tasks` → **ImportYeti** 执行“用 ImportInfo 补充匹配提单”：

- **留空“ImportInfo 公司档案链接”**：从本库有关联提单的公司/供应商中选择目标，自动查找 ImportInfo 公司页并分批补充。使用上方采集上限、请求间隔和重试失败选项；默认每轮最多 100 个实体、请求间隔 3000ms，支持上限 1–1000、间隔 2000–60000ms。
- **填写链接**：只处理指定公司页，保留原有单页模式。链接应为 `https://www.importinfo.com/<公司标识>`，不能填写 ImportYeti 链接、首页或带查询参数的搜索链接。非空但无效的链接会提示错误，不会转成自动批量。

自动匹配使用公开 `/companies?s=名称` 目录与名称/slug 候选，仅在规范化公司名唯一匹配并核对档案标题后写入；不会请求 `/search` 或 `/manifest`。更新范围仅限当前实体关联且提单号匹配的本库记录，不补造未匹配提单。目录与档案请求共用同一限速间隔。

任务自动创建 `iy_importinfo_enrichment` 保存匹配 URL、状态和进度。已完成或未找到结果的目标冷却 4 天；有新提单可提前再次处理。普通失败需勾选“重试失败目标”或使用 `--retry-failed` 才重试；访问受限会立即停止本批次，保存进度，冷却 24 小时后需显式再次执行。ImportInfo 补充仍由独立任务触发，不自动并入 ImportYeti 每 4 天主采集计划。

```bash
# 留空 URL：自动批量查找并补充
npm run importyeti:enrich-importinfo -- --max-targets 100 --delay-ms 3000

# 指定 URL：只处理该公司页
npm run importyeti:enrich-importinfo -- https://www.importinfo.com/gemtek-vietnam-corporation-limited

# 生产环境自动批量；重试此前普通失败目标
npm run importyeti:production -- enrich-importinfo --max-targets 100 --retry-failed
```

该命令按分提单号精确匹配后才回填；HS 编码仅在舱单明确列出时写入。若公开页未提供编码，页面会标记“原始舱单未提供”。

启动前后端后，可在侧栏进入 ImportYeti 页面（`/app/importyeti`）浏览数据库中的提单与实体数据；页面的后端查询复用当前 `TASK_ENV` 对应的 MySQL 配置。列表使用主键游标分页，不执行每页精确总数；概览数字来自 InnoDB 统计信息，为估算值。关键词使用 MySQL FULLTEXT 分词前缀搜索，不提供任意子串搜索。

需要手动创建 ImportYeti 数据库和表时，先执行 `mysql -u <用户名> -p < importyeti/database/bootstrap/create_database.sql`，再执行 `mysql -u <用户名> -p import_data < importyeti/database/migrations/001_initial_schema.sql`。脚本默认创建 `import_data`；如果改了库名，也要同步修改对应环境下的 `IMPORTYETI_*_DB_NAME`。也可在 `/app/tasks` 执行“初始化表与索引”任务；它只在显式点击后运行，不会随 API 启动自动执行。

百万行以上的索引构建会消耗磁盘、I/O 和构建时间。任务页“检查索引与查询计划”可只读查看 MySQL 版本、表大小估算、现有索引和 `EXPLAIN` 静态计划；“盘点并补齐索引”会补缺失的 B-Tree 索引，并创建 `importgenius_search` 侧表，按主键每批 100 条回填历史商品描述，进度保存在 `importgenius_search_backfill`，中断后可续跑。旧的 `product_description_generated` 若为虚拟生成列，不能用于 InnoDB FULLTEXT；独立侧表避免该限制，并让主表查询不执行 JSON 解析或前导通配符扫描，但会额外占用磁盘。

生产执行索引任务前，先核对 MySQL 版本、磁盘空间和现有索引。新增的百万行 B-Tree 索引可能耗时；FULLTEXT 建立还会消耗 I/O。完成后再用 `EXPLAIN ANALYZE` 核对真实扫描行数和耗时。应用内的“检查索引与查询计划”只执行静态 `EXPLAIN`，不会扫描全表，也不会代替生产数据上的实际计划验证。

采集器遵守各来源的 `robots.txt`，请求间隔至少 2 秒；ImportYeti 采集只访问 `/company/<slug>` 和 `/supplier/<slug>` 公开 profile，不调用被 robots 禁止的搜索路径。出现 401、403、429 或反爬挑战时会停止，不会尝试绕过。免费公开页只提供有限的提单和字段；未公开的字段不会推测。可在当前环境对应的 ImportYeti 配置文件中设置 `IMPORTYETI_STORE_RAW_HTML=1` 保存 ImportYeti 页面快照原文，默认只保存解析结果。

修复访问限制或确认目标可访问后，可用 `npm run importyeti:crawl -- --retry-blocked` 重新尝试被阻止的目标；普通解析/网络失败目标可用 `--retry-failed` 重试。

客户开发模块依赖项目内的 `my-robot` 目录。若部署版本没有包含该目录，Import Data 的采集与查询仍可启动；客户开发任务会明确显示不可用，相关进度接口返回 503。未提交的本地客户开发代码不会被自动纳入发布。
