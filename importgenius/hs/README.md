# ImportGenius 公司商品 HS 画像

读取每家公司全部**已存**提单，对照 USITC 官方当前税则，保存多个 HS 六位编码、可支持的美国 HTS 十位码、原文证据和不确定原因。公司对应多个商品，主要编码只是按独立提单支持数排序的候选。推断不代表真实申报结果。

## 使用

复用当前 ImportGenius 配置：`production` 读取 `config/.prod.importgenius`，`local` 读取 `config/.env.importgenius`。不增加数据库配置表单，也不回退到另一个环境。

```bash
# 官方资料同步和创建缺失侧表
npm run importgenius:hs:production -- sync

# 首次或继续处理，默认最多 200 家
npm run importgenius:hs:production -- classify

# 明确遍历全库，保存检查点；中断后原命令继续
npm run importgenius:hs:production -- classify --all

# 强制重新扫描并重新分析已有公司
npm run importgenius:hs:production -- classify --refresh --all

# 查看计数、版本和扫描位置
npm run importgenius:hs:production -- status
```

本地使用 `TASK_ENV=local npm run importgenius:hs -- <命令>`。生产命令直接操作已配置数据库，请保留原有备份策略。`classify` 不自动下载税则，未同步时会明确提示。

程序优先从 USITC 官方目录发现版本；静态下载受限时使用官方公开导出接口，并在导出前后核对当前版本。若服务器完全无法下载，可在 [官方导出页面](https://hts.usitc.gov/export) 选择 JSON、范围 0101 到 9999，再导入：

```bash
npm run importgenius:hs:production -- sync \
  --source-file /absolute/path/htsdata.json \
  --release-id 2026HTSRev22 \
  --source-url 'https://hts.usitc.gov/reststop/exportList?format=JSON&from=0101&to=9999&styles=true'
```

手工文件须自行确认官网显示版本；程序校验结构、大小、哈希和来源地址，不能仅凭文件名证明来源真实性。下载缓存位于忽略提交的 `importgenius/hs/data/`。

## 页面与任务

- `/app/tasks`：“同步 ImportGenius 商品税则库”“分析公司商品 HS 编码（继续 200 家）”“查看公司 HS 分析进度”。首次同步后，重复分析即可续跑；页面无需填写额外参数。
- `/app/importgenius`：输入 HS6 或选择画像状态进行筛选，打开公司的“HS 证据”查看分页原文、编码定义、候选理由、缺失属性和税则版本。旧画像会明确标记待更新。
- 生产写任务使用现有控制令牌与确认；只读状态查询不启动分析。没有新增定时器。

## 数据可靠性

1. **原文编码**：仅提取带 HS/HTS 标签或明确结构字段的编码；保留原长度、国别和源路径。国外八位/十位不直接当作美国 HTS10，也不补零。
2. **规则推断 / 待核对候选**：对照完整层级定义检索，缺少材质、用途、加工方式等属性时保留待核对。排序分不是正确概率；宽泛描述可以没有 HS6。
3. **覆盖**：已存提单、有描述提单、未确定提单分别计数；来源声明的总票数不等于已存明细。描述数组保留整组证据，不伪造商品行或货值占比。
4. **版本与注释**：保留税则版本和哈希。官方 JSON 不包含全部类注、章注，当前版本匹配也不证明历史申报日期适用。CROSS 仅提供手动核查入口；未宣称自动裁定核验。
5. **增量**：完整输入指纹、官方版本与规则版本组成缓存键。现有入库新增/更正提单后，同事务写待更新队列；直接用 SQL 改原表时，请用 `--refresh --all` 重新扫描。

`database/schema.sql` 为创建侧表的 SQL 模板，`{{COMPANY_ID_TYPE}}` 由初始化程序替换成真实 `importgenius.id` 类型。不直接修改原始表或把猜测写回原始 JSON。详细流程、时序图与数据模型见 [设计文档](../../docs/superpowers/specs/2026-10-31-importgenius-hs-design.md)。
