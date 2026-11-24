# 客户补全交互时序图

本页对应当前 SerpAPI + Prospeo Free 三家 pilot。所有步骤由独立程序执行，无需 Agent 决定或点击；详见 [整体流程](workflow.md)、[运行配置](../README.md)、[服务与预算](services-and-pilot-budget.md)。

## 1. check 与 pilot 入口和 Free 预检

任务页通过 bridge 调用同一 pilot，并只读固定 .env 的 LEAD_ 字段，服务端显式环境优先；CLI 不经过页面运行器。doctor 只检查配置，check/pilot 才读取账户。

```mermaid
sequenceDiagram
    autonumber
    actor U as 用户或外部调度
    participant CLI as cli.execute
    participant G as budget guard
    participant W as web SerpAPI
    participant C as contacts Prospeo
    participant A as Account API
    participant SRC as source
    participant P as pipeline
    participant S as store

    U->>CLI: check 或 pilot
    CLI->>CLI: 解析环境与参数，检查 Key
    alt pilot 缺 Key 或含非 SerpAPI 搜索层
        CLI-->>U: CONFIGURATION_REQUIRED 或配置错误，不采集
    else 配置可检查
        CLI->>G: preflight
        G->>W: readSearchAccount
        W->>A: GET SerpAPI account.json，不搜索
        A-->>W: 套餐、余额及可能的私有字段
        W-->>G: 仅白名单套餐和计数
        G->>C: readAccount
        C->>A: GET Prospeo account-information
        A-->>C: 套餐与积分
        C-->>G: 白名单账户信息
        G->>G: 确认 Free，保留余额和限速信息
        G-->>CLI: ready 或 blocked，现金上限 0
        alt check
            CLI-->>U: 预检报告，非就绪退出码 2
        else pilot 不就绪
            CLI-->>U: PREFLIGHT_FAILED，不采集
        else pilot 就绪
            CLI->>SRC: 只读三家原始文件或 ID
            SRC-->>CLI: 标准来源，数据库事务已关闭
            CLI->>P: runBatch 与同一 guard
            P->>S: acquire，整批独占并 heartbeat
            P->>P: 逐家公司执行第 2 图
            P->>S: finally release
            P-->>CLI: jobs、字段报告、缺失原因
            CLI-->>U: 输出及可选 report.json
        end
    end
```

pilot 最多三家，默认每家两人；开启 Prospeo 联系人/手机揭示，关闭 Apollo 付费与 Hunter 验证。预检不购买额度，也不保证余额够全轮或一定有目标联系人。账户检查短时缓存 60 秒，请求前仍检查余额/持久限额。

页面还有 activeRunId 限制；CLI 没有该页面槽位，仍不能绕 store 锁。普通 run/worker 保留，worker 只重读配置来源，不每天自动选择 100 家。

## 2. 单家公司：官网发现到人员

```mermaid
sequenceDiagram
    autonumber
    participant P as pipeline
    participant S as store
    participant D as discovery
    participant W as web
    participant E as extractor
    participant C as Prospeo

    P->>S: 读 job、checkpoint 和稳定 provider intent
    alt pending 或配置冻结未解除
        P->>P: 保存或复用 partial，本公司不重复消费
    else 作业有效或未到重试时间
        P->>P: skipped
    else 新建或可恢复
        loop 从 tier_index 继续：Google 3、Bing 2、DDG 2
            P->>D: 有限名称、地址、来源标签模板
            loop 当前层 maxQueries 内
                P->>W: search(query, provider=serpapi, engine)
                Note over P,W: 缓存优先，实际请求须经过第 3 图
                W-->>P: 标准结果或 restricted
                P->>S: 保存 query_index 和层级诊断
            end
            P->>D: host 去重，最多三个候选
            loop 未读候选且页面预算允许
                P->>W: fetchPage
                W-->>P: HTTP 或独立浏览器结果
                P->>E: 可用页面才解析
                E-->>P: 名称地址、渠道、同卡人员、链接
                P->>S: 保存页面与候选进度
            end
            P->>D: matchCompany，检查竞争域名
            alt confirmed
                P->>P: 离开搜索循环
            else 还有下一层
                P->>S: tier_index 加一并保存原因
            end
        end
        P->>P: 同 host 站内队列，最多两条链接边
        P->>S: 保存公开邮箱、电话、社媒与证据
        opt identity confirmed 且有官网
            P->>P: PSL 归一为可注册公司域名
            P->>C: searchPeople，第一页并保留最多三候选
            C-->>P: 采购优先的 person_id，尚未揭示联系方式
            loop 默认前两人，显式最多三人
                P->>C: enrichPerson，only_verified_mobile=true
                C-->>P: 供应商手机/工作邮箱或无匹配/不确定
                P->>S: 保存人员和接口状态
            end
        end
        P->>P: validate，pilot 邮箱验证关闭
        P->>P: complete，计算覆盖和缺失
        P->>S: 保存结果与下次调度状态
    end
```

每家逻辑查询 3/2/2 与实际请求预算是两件事；同一 scope 全部公司与重跑共享 45 搜索。身份未确认不请求域名人员。provider 与 engine 同时进入缓存/指纹；三引擎仍同一家服务商。

completed 只要求确认公司且有公开渠道，不等于采购或手机已验证。Prospeo VERIFIED/mobile 属于供应商报告，本人归属和当前任职仍未确认。

## 3. 请求前的缓存、余额和原子预算

```mermaid
sequenceDiagram
    autonumber
    participant P as pipeline.cached
    participant S as store
    participant A as web 或 contacts
    participant B as beforeRequest
    participant G as budget guard
    participant X as 外部接口

    P->>S: 检查稳定 intent，再读有效缓存
    alt 已有 pending intent
        S-->>P: 阻止重复消费，partial
    else 缓存命中且未 refresh
        S-->>P: 缓存，不发请求或扣新预算
    else 未命中
        P->>A: 方法调用与 context
        A->>A: Key、开关、输入和公网边界检查
        A->>B: kind、provider、engine、脱敏稳定 key
        B->>B: 串行检查停止、租约与单公司请求数
        B->>G: prepare，检查 Free 及账户余量
        alt 套餐、余额或单公司上限拒绝
            G-->>A: 明确异常，不发送
        else 可预留
            B->>S: reserveUsage，UTC 日请求额度
            B->>G: reserve，当前操作与稳定 intent
            G->>S: reserveBudget，原子累计和滚动限额
            alt 持久预算拒绝
                S-->>P: BUDGET_EXCEEDED 或 PILOT_BUDGET_EXHAUSTED
                Note over P,X: 不发送；短速率等待可重试，累计耗尽待配置
            else 预留成功
                S-->>G: 预留及 Prospeo intent 已持久化
                B->>S: 保存 job usage 和必要 pending_request
                B-->>A: 允许发送
                A->>X: 实际 API 请求
                X-->>A: 结果或异常
                A-->>P: 安全标准化响应
                alt 明确结果
                    P->>S: 可用结果缓存，settle intent
                else 202、网络不确定或 5xx
                    P->>S: 保留 intent/request_id，partial
                end
            end
        end
    end
```

累计搜索 45；Prospeo 默认 63 积分、显式最多 93、人员搜索最多 3 页；请求间隔至少 1.1 秒，另有操作分钟/滚动日上限。公司/日额度先预留，供应商预算随后原子预留；进程在发送前中断也可能保留计次，所以它是保守意图账本，不是最终账单。

SerpAPI Key 只用于请求，预算 key、日志、结果和错误中不保留；API 重定向直接拒绝。账户读取使用 account_check，不计搜索/揭示积分。目标页面重定向和浏览器资源仍分别计次。

## 4. HTTP 与独立浏览器

```mermaid
sequenceDiagram
    participant P as pipeline
    participant W as web.fetchPage
    participant T as 公网 DNS 与安全传输
    participant H as 公开目标网站
    participant B as 独立空浏览器 context

    P->>W: fetchPage(url)
    W->>T: 校验 URL、DNS、端口，先预算
    T->>H: HTTP GET
    H-->>W: 正文、状态或重定向
    alt 正文至少 150 字，内容类型受支持且非错误
        W-->>P: http / ok
    else 私网、超大小、受限、挑战或 HTTP 错误
        W-->>P: restricted 或 failed
    else 薄页或可回退网络失败，且浏览器启用
        W->>B: 正常渲染，不加载个人 profile
        B->>T: 每个导航/资源均检查与计次
        T->>H: 允许的 GET/HEAD
        H-->>B: 响应
        Note over B,H: 禁 POST、图片、媒体、字体、WebSocket，资源数/字节有上限
        B-->>W: DOM 或 render_error
        W-->>P: browser 状态，保留原 HTTP 原因
    end
```

401/403/429、验证码和登录墙不通过浏览器绕过。默认 API 搜索不使用公共 HTML 渲染；旧实验搜索路径另需显式配置，pilot 不允许。

## 5. 不确定结果和配置冻结

```mermaid
sequenceDiagram
    participant P as pipeline
    participant S as store
    participant A as Prospeo
    P->>S: 原子预留积分与稳定 Search/Enrich intent
    P->>A: 实际请求
    alt 明确响应
        A-->>P: 成功、无匹配或明确拒绝
        P->>S: 缓存适用结果，settle intent
    else pending 或结果未知
        A-->>P: 202、网络中断或 5xx
        P->>S: 保留 pending 与 request_id，partial
    end
    Note over P,S: 下一次启动、规则变化、refresh
    P->>S: 查询稳定 provider intent
    alt 仍 pending
        S-->>P: 需要人工对账
        P->>P: 不重复购买；可继续其他公司
    else 无 pending，但累计预算或余额不足
        P->>S: partial + resume_requires_configuration
        Note over P,S: 同配置 worker 跳过；有效配置变化或显式 refresh 后再评估
    end
```

人员手机意图以真实 person_id 与请求语义为键，不能换官网域名重买来绕过未知请求。当前没有自动轮询/回调对账命令；不能仅删除 pending 再跑。普通取消保存 queued 和原 checkpoint，未确定请求仍保留。

同一状态/scope 预算跨重启；提高 cap 不增加远端余额，refresh 不清预算/pending，保留一份 previous_result 历史快照。成功缓存仍 domain 隔离，同人跨品牌域名可能再消费；未知请求才是全局 person_id 保护。旧 QA 覆盖0及新组件测试均不是新三家端到端成功。
