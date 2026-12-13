# 数据源环境配置

应用、任务 worker 和 CLI 共用此目录。配置路径固定在项目根目录下，不随 `cwd` 变化，也不再读取项目根目录旧的 `.env.importgenius` / `.env.importyeti`。

## 文件与环境对应

| TASK_ENV | 数据源 | 配置文件 | 新配置标准前缀 |
| --- | --- | --- | --- |
| local | ImportGenius | `.env.importgenius` | `IMPORTGENIUS_LOCAL_DB_*` |
| production | ImportGenius | `.prod.importgenius` | `IMPORTGENIUS_PRODUCTION_DB_*` |
| local | ImportYeti | `.env.importyeti` | `IMPORTYETI_LOCAL_DB_*` |
| production | ImportYeti | `.prod.importyeti` | `IMPORTYETI_PRODUCTION_DB_*` |

现有四份配置直接保留或编辑。需要新建时，按上表路径和标准前缀手动创建文件，再填写账号和数据库地址。生产 ImportGenius 提供 `.prod.importgenius.example` 样例；以下命令在项目根目录执行，`cp -n` 不覆盖现有配置：

```bash
cp -n config/.prod.importgenius.example config/.prod.importgenius
```

四个真实配置文件已忽略 Git；`.prod.importgenius.example` 只包含占位连接信息和空令牌，可提交。

## 连接字段与优先级

每个标准前缀后填写 `HOST`、`PORT`、`USER`、`PASSWORD`、`NAME`，例如 `IMPORTGENIUS_PRODUCTION_DB_HOST`。含 `#` 的密码必须用引号包住，防止被当作注释：

```dotenv
IMPORTGENIUS_PRODUCTION_DB_PASSWORD="replace#this-password"
```

数据库连接字段按以下顺序取值：

1. 当前 `TASK_ENV` 对应的外部标准环境变量。
2. 当前选中配置文件中的标准变量。
3. 当前选中文件内兼容的旧键名，如 `IMPORTGENIUS_DB_*`、`IMPORTYETI_DB_*` 或 `*_LOCAL_DB_*`。

旧键名兼容用于保留现有配置；新文件采用上表标准前缀。兼容仅作用于所选文件：生产不会读取本地 `.env.*` 文件，也不会从进程环境中的 `*_LOCAL_DB_*` 取值。配置读取不会把文件中的键批量写入 `process.env`，数据库、采集器、详情补充和 CLI 通过公共读取器获取各自选项。

未知或未显式指定 `TASK_ENV` 会报错；缺少必要连接项也会报错。若通过外部环境完整提供当前环境的标准数据库配置，则可省略对应文件，包括生产配置文件。

修改数据库配置后需重启后端，或重新运行 CLI 任务；已有连接池不会在运行中热切换数据库。根目录旧 `.env*.example` 如仍保留，仅作历史说明；当前文件名和字段以上表为准。

## 连接池与采集选项

相应数据源文件还可保留以下选项：

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| `IMPORTGENIUS_DB_CONNECTION_LIMIT` | `10` | ImportGenius 连接池上限 |
| `IMPORTGENIUS_RETRY_ATTEMPTS` | `4` | ImportGenius 暂时性请求/数据库错误的总尝试次数，包含首次执行 |
| `IMPORTGENIUS_COUNTRY` | `usa` | 直接运行历史单独入库脚本时的国家；任务页与 CLI 显式参数不受此项覆盖 |
| IMPORTGENIUS_ANALYTICS_ACCESS_LOG | 未配置时关闭 | ImportGenius 访问分析使用的 Nginx combined 格式日志绝对路径；实时采集要求日志行包含 `$http_host`，且只接收目标站点 Host。建议使用域名专属日志。API 启动时补读日志，之后监听目录变更，并支持同名前缀轮转及 `.gz` 文件 |
| IMPORTGENIUS_ANALYTICS_IP_TOKEN | 生产环境必填 | 保护访问分析中的原始 IP 明细和手动地域查询接口；在分析页输入此值。汇总接口仍使用 `TASK_CONTROL_TOKEN` |
| `IMPORTYETI_DB_CONNECTION_LIMIT` | `10` | ImportYeti 连接池上限 |
| `IMPORTYETI_DELAY_MS` | `3000` | ImportYeti 请求间隔，至少 2000 ms |
| `IMPORTYETI_TIMEOUT_MS` | `25000` | ImportYeti 请求超时，至少 10000 ms |
| `IMPORTYETI_USER_AGENT` | `import-data-local/1.0` | ImportYeti 请求标识，可按部署填写 |
| `IMPORTYETI_STORE_RAW_HTML` | `0` | `1` 保存公开页原始 HTML，否则仅保存解析结果 |

## 客户资料读取令牌

任务执行、终止和定时器启停不需要令牌。生产 `/app/analytics` 汇总接口始终要求 `TASK_CONTROL_TOKEN`；缺少配置时拒绝读取。Robot 客户明细读取也可选用该令牌保护，本项目默认关闭 Robot 读取令牌要求。

客户开发明细的读取方式也从 `.prod.importgenius` 配置：

```dotenv
IMPORTGENIUS_ROBOT_READ_REQUIRE_TOKEN=false
```

设为 `false` 时，客户开发“进度与名单”页面进入后直接由后端查询数据库，页面无需填写读取令牌。配置中不返回令牌或数据库口令给浏览器。设为 `true`（缺省值）时，生产 Robot 客户明细读取需要 `TASK_CONTROL_TOKEN`；访问分析汇总始终需要该令牌。访问分析页面只在当前页面内存中保留用户输入，并通过请求头发送，不写入浏览器存储。任务的启动、终止、重试、继续、初始化、核对和定时器启停均不校验此令牌。环境变量中的同名读取选项优先于文件。

```dotenv
TASK_CONTROL_TOKEN="replace-with-a-long-random-token"
```

此启动加载只允许 `TASK_CONTROL_TOKEN` 一个键；不会读取 `.prod.importyeti` 中的值，不会把数据库配置键批量写入进程环境，也不允许文件改变 `TASK_ENV` / `NODE_ENV`。非空进程环境值优先；未设置或空值时使用 `.prod.importgenius` 中的值。生产访问分析需要该令牌；Robot 读取关闭令牌保护时可不填写：

```bash
unset TASK_CONTROL_TOKEN
npm run server
```

修改文件中的令牌后需重启 API，运行中的服务不会自动更换控制令牌。

## 启动方式

```bash
# 本地 API，脚本设置 TASK_ENV=local
npm run server:dev

# 生产 API，脚本设置 TASK_ENV=production、NODE_ENV=production
# 生产访问分析需要令牌；Robot 客户明细读取令牌按 IMPORTGENIUS_ROBOT_READ_REQUIRE_TOKEN 配置
npm run server

# 同时启动 React 开发服务器与本地环境 API
npm run start:all:dev

# 同时启动 React 开发服务器与生产环境 API，用于本机联调
npm run start:all:prod

# 生产 ImportYeti CLI，使用 config/.prod.importyeti
npm run importyeti:production -- status
```

任务接口检查 `Origin` 请求头是否存在且格式有效，不比对来源域名、协议和端口，也不依赖代理转发的来源信息。任务写操作不校验控制令牌；页面仍保留生产操作确认。`TASK_ALLOW_LOCAL_DEV_ORIGIN` 不参与任务接口校验。

生产 API 保持单实例：启动后自动启用 ImportGenius 周日 00:00（Asia/Shanghai）采集，并加载 ImportYeti 每 4 天全流程计划（首次默认启用，本地默认关闭）。ImportYeti 启停状态与执行时间保存在 `logs/tasks/schedulers/importyeti-every-four-days-<环境>.json`，部署升级需保留该目录，避免重置周期。两个计划在任务页分别启停；完整流程与首次触发规则见根目录 README 的“采集定时任务”。任务日志仍保存到项目根目录 `logs/tasks/`，旧 `logs/scheduler/` 历史仍可查询及清理。
